/**
 * Regenerates the MCP server in src/generated with the repository-pinned
 * openapi-mcp-generator from openapi.json, Splitwise's official API description 3.0.0.
 *
 * Source: the document embedded in https://dev.splitwise.com/, retrieved 2026-12-25
 * and committed unchanged. Splitwise maintains it in https://github.com/splitwise/api-docs.
 * openapi.overlay.yaml adds the tool names and what differs for the web session,
 * openapi.filter.yaml keeps the read-only operations. Outbound calls are routed to
 * dispatch() in src/api.ts. src/index.ts is hand-written and not touched.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";

const root = import.meta.dir;
const build = join(root, ".build");
const format = (input: string, ...options: string[]) =>
  execFileSync(
    join(root, "node_modules/.bin/openapi-format"),
    [join(root, input), ...options, "-o", join(build, "openapi.json"), "--no-sort"],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
mkdirSync(build, { recursive: true });
format("openapi.json", "--overlayFile", join(root, "openapi.overlay.yaml"));
format(".build/openapi.json", "--filterFile", join(root, "openapi.filter.yaml"));

generateOpenApiServer({
  workerDir: root,
  openapi: ".build/openapi.json",
  serverName: "splitwise",
  envInterface: "SplitwiseEnv",
  dispatchModule: "../api.js",
  outputSchema: true,
});

if (!process.env.KEEP) rmSync(build, { recursive: true, force: true });
