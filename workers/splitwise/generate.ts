/**
 * Regenerates the MCP server in src/generated with the repository-pinned
 * openapi-mcp-generator from Splitwise's official API description, fetched from
 * https://github.com/splitwise/api-docs at the commit below (the source of
 * https://dev.splitwise.com/).
 *
 * openapi.overlay.yaml adds the tool names and what differs for the web session,
 * openapi.filter.yaml keeps the read-only operations. Outbound calls are routed to
 * dispatch() in src/api.ts. src/index.ts is hand-written and not touched.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";

const revision = "7d3490d753600cfd59a4b32fe056a822071e8b1b";

const root = import.meta.dir;
const build = join(root, ".build");
const format = (input: string, ...options: string[]) =>
  execFileSync(
    join(root, "node_modules/.bin/openapi-format"),
    [join(root, input), ...options, "-o", join(build, "openapi.json"), "--no-sort"],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
const source = join(build, "api-docs");
const git = (...args: string[]) =>
  execFileSync("git", ["-C", source, ...args], { stdio: ["ignore", "ignore", "inherit"] });

rmSync(build, { recursive: true, force: true });
mkdirSync(source, { recursive: true });
git("init", "-q");
git("fetch", "-q", "--depth", "1", "https://github.com/splitwise/api-docs.git", revision);
git("checkout", "-q", "FETCH_HEAD");
format(".build/api-docs/splitwise.yaml", "--overlayFile", join(root, "openapi.overlay.yaml"));
format(".build/openapi.json", "--filterFile", join(root, "openapi.filter.yaml"));

generateOpenApiServer({
  workerDir: root,
  openapi: ".build/openapi.json",
  serverName: "splitwise",
  envInterface: "SplitwiseEnv",
  dispatchModule: "../api.js",
  outputSchema: true,
});

rmSync(build, { recursive: true, force: true });
