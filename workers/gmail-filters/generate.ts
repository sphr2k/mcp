/**
 * Regenerates openapi.yaml and the MCP server in src/generated, only with tools:
 *
 * 1. Google's discovery documents (openapi/discovery, pinned snapshots; refresh
 *    with `bun run discovery`) are converted to Swagger 2 by
 *    google-discovery-to-swagger and to OpenAPI 3 by swagger2openapi.
 * 2. openapi-format keeps the operations in openapi/<api>.filter.yaml and applies
 *    the overlays: common.overlay.yaml, then <api>.overlay.yaml (tool names,
 *    annotations, our input rules).
 * 3. openapi-merge-cli joins the Google APIs and the local Desired Rules
 *    contract into openapi.yaml (committed for review).
 * 4. The repository-pinned openapi-mcp-generator builds the MCP server. Outbound
 *    calls are routed to dispatch() in src/api.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { convert } from "google-discovery-to-swagger";
import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";

const root = import.meta.dir;
const spec = join(root, "openapi");
const build = join(spec, "build");
const bin = (name: string) => join(root, "node_modules/.bin", name);
const run = (command: string, args: string[], cwd = root) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
const apis = { gmail: "gmail.v1", script: "script.v1", drive: "drive.v3" };

rmSync(build, { recursive: true, force: true });
mkdirSync(build, { recursive: true });
for (const [api, discovery] of Object.entries(apis)) {
  const swagger = join(build, `${api}.swagger.json`);
  const oas = join(build, `${api}.oas.json`);
  const document = JSON.parse(readFileSync(join(spec, "discovery", `${discovery}.json`), "utf8"));
  writeFileSync(swagger, JSON.stringify(convert(document)));
  run(bin("swagger2openapi"), ["--patch", "-o", oas, swagger]);
  const format = (input: string, output: string, ...options: string[]) =>
    run(bin("openapi-format"), [input, ...options, "-o", output, "--no-sort"]);
  format(
    oas,
    oas,
    "--filterFile",
    join(spec, `${api}.filter.yaml`),
    "--overlayFile",
    join(spec, "common.overlay.yaml"),
  );
  format(oas, oas, "--overlayFile", join(spec, `${api}.overlay.yaml`));
  format(oas, join(build, `${api}.json`), "--filterFile", join(spec, "unused.yaml"));
}
run(bin("openapi-merge-cli"), ["--config", join(spec, "merge.json")], spec);
run(bin("openapi-format"), [
  join(build, "merged.json"),
  "-o",
  join(root, "openapi.yaml"),
  "--no-sort",
]);
// The Worker build snapshots this directory; leave no intermediates behind.
rmSync(build, { recursive: true, force: true });

generateOpenApiServer({
  workerDir: root,
  serverName: "gmail-filters",
  envInterface: "GmailEnv",
  dispatchModule: "../api.js",
});
execFileSync(join(root, "../../node_modules/.bin/vp"), ["fmt", join(root, "openapi.yaml")], {
  cwd: join(root, "../.."),
  stdio: "inherit",
});
