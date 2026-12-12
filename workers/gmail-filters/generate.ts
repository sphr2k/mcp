/**
 * Regenerates the MCP server in src/generated from openapi.yaml with the
 * repository-pinned openapi-mcp-generator. Outbound calls are routed to
 * dispatch() in src/api.ts, which owns the Google token and Gmail rules.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = import.meta.dir;
const scratch = mkdtempSync(join(tmpdir(), "gmail-filters-"));
try {
  const output = join(scratch, "mcp");
  execFileSync(
    "bun",
    [
      join(root, "../../node_modules/openapi-mcp-generator/bin/openapi-mcp-generator.js"),
      "--input",
      join(root, "openapi.yaml"),
      "--output",
      output,
      "--server-name",
      "gmail-filters",
      "--server-version",
      "1.0.0",
      "--transport",
      "cloudflare-worker",
      "--inbound-auth",
      "bearer",
    ],
    { stdio: "inherit" },
  );
  const generated = join(root, "src/generated");
  mkdirSync(generated, { recursive: true });
  for (const file of ["index.ts", "tools.ts", "upstream-auth.ts", "playground.ts"]) {
    let source = readFileSync(join(output, "src", file), "utf8");
    if (file === "index.ts") {
      const outbound = "const response = await fetch(url.toString(), {";
      if (source.split(outbound).length !== 2) throw new Error("Generator fetch hook changed");
      source =
        'import { dispatch, type GmailEnv } from "../api.js";\n' +
        source
          .replace("export interface Env {", "export interface Env extends GmailEnv {")
          .replace(outbound, "const response = await dispatch(env, url, {");
    }
    writeFileSync(join(generated, file), source);
  }
  execFileSync(join(root, "../../node_modules/.bin/vp"), ["fmt", generated], {
    cwd: join(root, "../.."),
    stdio: "inherit",
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
