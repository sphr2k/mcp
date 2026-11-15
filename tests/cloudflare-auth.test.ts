import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflareCredentials } from "../src/cli/cloudflare-auth";

function fixture(accounts = [{ id: "account-1" }], expiration = Date.now() + 3600_000) {
  const root = mkdtempSync(join(tmpdir(), "mcp-cf-auth-"));
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  mkdirSync(join(root, ".config/cloudflare/config"), { recursive: true });
  const profile = join(root, ".config/cloudflare/config/default.json");
  writeFileSync(
    profile,
    JSON.stringify({
      oauth_token: "fake-login-oauth-token",
      expiration_time: new Date(expiration).toISOString(),
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(root, "node_modules/.bin/cf"),
    `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ authenticated: true, accounts })}'\n`,
    { mode: 0o755 },
  );
  return {
    root,
    env: { HOME: root } as NodeJS.ProcessEnv,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("uses and validates existing cf auth login without a user-managed API token", async () => {
  const f = fixture();
  try {
    expect(await cloudflareCredentials(f.root, f.env)).toEqual({
      apiToken: "fake-login-oauth-token",
      accountId: "account-1",
    });
  } finally {
    f.cleanup();
  }
});

test("reuses optional CI API token without executing cf login", async () => {
  expect(
    await cloudflareCredentials("/not/a/real/path", {
      CLOUDFLARE_API_TOKEN: "ci-token",
      CLOUDFLARE_ACCOUNT_ID: "account-2",
    } as NodeJS.ProcessEnv),
  ).toEqual({ apiToken: "ci-token", accountId: "account-2" });
});

test("fails closed for ambiguous Cloudflare accounts and expired cf login", async () => {
  const multiple = fixture([{ id: "a" }, { id: "b" }]);
  try {
    await expect(cloudflareCredentials(multiple.root, multiple.env)).rejects.toThrow(
      "Multiple Cloudflare accounts",
    );
  } finally {
    multiple.cleanup();
  }
  const expired = fixture([{ id: "a" }], Date.now() - 30_000);
  try {
    await expect(cloudflareCredentials(expired.root, expired.env)).rejects.toThrow(
      "OAuth cache unavailable",
    );
  } finally {
    expired.cleanup();
  }
});

test("honors a directory-activated cf OAuth profile reported by cf auth whoami", async () => {
  const f = fixture();
  try {
    const activeProfile = join(f.root, ".config/cloudflare/config/activated.json");
    writeFileSync(
      activeProfile,
      JSON.stringify({
        oauth_token: "selected-login-token",
        expiration_time: new Date(Date.now() + 3600_000).toISOString(),
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(f.root, "node_modules/.bin/cf"),
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ authenticated: true, accounts: [{ id: "account-1" }], authSource: `OAuth token from ${activeProfile}` })}'\n`,
      { mode: 0o755 },
    );
    expect(await cloudflareCredentials(f.root, f.env)).toEqual({
      apiToken: "selected-login-token",
      accountId: "account-1",
    });
  } finally {
    f.cleanup();
  }
});
