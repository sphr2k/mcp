/**
 * Regenerates openapi.yaml and the MCP server in src/generated, only with tools:
 *
 * 1. Google's discovery documents (openapi/discovery, pinned snapshots; refresh
 *    with `bun run discovery`) are converted to Swagger 2 by
 *    google-discovery-to-swagger and to OpenAPI 3 by swagger2openapi.
 * 2. openapi-format keeps the operations in openapi/<api>.filter.yaml and applies
 *    the overlays: common.overlay.yaml, then <api>.overlay.yaml (tool names,
 *    annotations, our input rules).
 * 3. openapi-merge-cli joins the APIs into openapi.yaml (committed for review).
 * 4. The repository-pinned openapi-mcp-generator builds the MCP server. Outbound
 *    calls are routed to dispatch() in src/api.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convert } from "google-discovery-to-swagger";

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
  execFileSync(
    join(root, "../../node_modules/.bin/vp"),
    ["fmt", generated, join(root, "openapi.yaml")],
    {
      cwd: join(root, "../.."),
      stdio: "inherit",
    },
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
