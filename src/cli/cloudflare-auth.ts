import { readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { execa } from "execa";
import { z } from "zod";

const profileSchema = z.object({ oauth_token: z.string().min(1), expiration_time: z.string() });
const whoamiSchema = z.object({
  authenticated: z.literal(true),
  accounts: z.array(z.object({ id: z.string() })),
  authSource: z.string().optional(),
});

/** Use the existing cf CLI login, including its OAuth token refresh.
 * Explicit API credentials remain available for noninteractive CI runs only.
 * The CLI OAuth cache path is not a public cf API and must be checked on updates.
 */
export async function cloudflareCredentials(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ apiToken: string; accountId: string }> {
  if (env.CLOUDFLARE_API_TOKEN) {
    if (!env.CLOUDFLARE_ACCOUNT_ID)
      throw new Error("CLOUDFLARE_ACCOUNT_ID required with CLOUDFLARE_API_TOKEN");
    return { apiToken: env.CLOUDFLARE_API_TOKEN, accountId: env.CLOUDFLARE_ACCOUNT_ID };
  }
  const profile = env.CF_MCP_PROFILE || "default";
  if (!/^[a-zA-Z0-9_-]+$/.test(profile)) throw new Error("Invalid cf profile name");
  // cf performs the normal OAuth refresh before we read its cached access token.
  // This is a compatibility fallback for local interactive users, not a public cf API.
  let whoami: z.infer<typeof whoamiSchema>;
  try {
    const result = await execa(
      join(projectRoot, "node_modules/.bin/cf"),
      ["auth", "whoami", ...(env.CF_MCP_PROFILE ? ["--profile", profile] : [])],
      { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
    );
    whoami = whoamiSchema.parse(JSON.parse(result.stdout));
  } catch {
    throw new Error(
      "Cloudflare SDK needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or cf auth login",
    );
  }
  const accountId =
    env.CLOUDFLARE_ACCOUNT_ID ??
    (whoami.accounts.length === 1 ? whoami.accounts[0]?.id : undefined);
  if (!accountId) throw new Error("Multiple Cloudflare accounts; set CLOUDFLARE_ACCOUNT_ID");
  try {
    // cf auth activate may select a directory-bound profile even without
    // CF_MCP_PROFILE. Follow the profile path confirmed by the CLI.
    const activeSource = whoami.authSource?.startsWith("OAuth token from ")
      ? whoami.authSource.slice("OAuth token from ".length)
      : undefined;
    if (activeSource && (!isAbsolute(activeSource) || !activeSource.endsWith(".json")))
      throw new Error("Unexpected cf OAuth profile location");
    const path =
      activeSource ?? join(env.HOME || homedir(), ".config/cloudflare/config", profile + ".json");
    const data = profileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    if (
      !Number.isFinite(Date.parse(data.expiration_time)) ||
      Date.parse(data.expiration_time) <= Date.now() + 5000
    )
      throw new Error("Expired cf OAuth token");
    return { apiToken: data.oauth_token, accountId };
  } catch {
    throw new Error("Cloudflare OAuth cache unavailable; set CLOUDFLARE_API_TOKEN instead");
  }
}
