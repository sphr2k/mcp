/**
 * Regenerates the MCP server in src with the repository-pinned
 * openapi-mcp-generator from openapi.yaml, the pinned snapshot of DHL's
 * official "Unified Shipment Tracking API" v1.5.8 (OpenAPI 3.0.0).
 *
 * Source: https://developer.dhl.com/sites/default/files/2026-08/track_v1.5.8.yaml
 * (linked from https://developer.dhl.com/tracking). Retrieved 2026-12-12 and
 * committed unchanged. Outbound calls are routed to dispatch() in src/api.ts.
 * src/gateway.ts is hand-written and not touched.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DHL_API_BASE } from "./src/api.ts";

const root = import.meta.dir;
const scratch = mkdtempSync(join(tmpdir(), "dhl-"));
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
      "dhl",
      "--server-version",
      "1.0.0",
      "--transport",
      "cloudflare-worker",
      "--inbound-auth",
      "bearer",
      // The spec lists the sandbox first; the Worker always calls production.
      "--base-url",
      DHL_API_BASE,
    ],
    { stdio: "inherit" },
  );
  const generated = join(root, "src");
  const files = ["index.ts", "tools.ts", "upstream-auth.ts", "playground.ts"];
  for (const file of files) {
    let source = readFileSync(join(output, "src", file), "utf8");
    if (file === "index.ts") {
      const outbound = "const response = await fetch(url.toString(), {";
      if (source.split(outbound).length !== 2) throw new Error("Generator fetch hook changed");
      source =
        'import { dispatch, type DhlEnv } from "./api.js";\n' +
        source
          .replace("export interface Env {", "export interface Env extends DhlEnv {")
          .replace(outbound, "const response = await dispatch(env, url, {");
    }
    writeFileSync(join(generated, file), source);
  }
  execFileSync(
    join(root, "../../node_modules/.bin/vp"),
    ["fmt", ...files.map((file) => join(generated, file))],
    { cwd: join(root, "../.."), stdio: "inherit" },
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
