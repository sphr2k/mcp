/**
 * The shared generation step of every OpenAPI Worker: runs the repository-pinned
 * openapi-mcp-generator (cloudflare-worker transport, bearer inbound auth), routes
 * its outbound fetch to the Worker's dispatch(), drops the browser playground,
 * writes the shared adapter and formats the result with `vp fmt`.
 *
 * Each Worker's generate.ts keeps only its own pre-steps and calls this.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTER_SOURCE, compactJson, routeOutbound, stripPlayground } from "./openapi-adapter.ts";

const repository = join(import.meta.dir, "..");

export type GenerateOptions = {
  /** The Worker directory. */
  workerDir: string;
  /** OpenAPI file, relative to workerDir. */
  openapi?: string;
  serverName: string;
  serverVersion?: string;
  /** Overrides the spec's server URL (--base-url). */
  baseUrl?: string;
  /** The Env interface the generated Env extends, exported by dispatchModule. */
  envInterface: string;
  /** Module that exports dispatch() and envInterface, as imported from outDir. */
  dispatchModule: string;
  /** Declare output schemas and refuse responses that do not match them (--output-schema). */
  outputSchema?: boolean;
  /** Output directory, relative to workerDir. */
  outDir?: string;
};

/** Returns the directory with the written files. */
export function generateOpenApiServer(options: GenerateOptions): string {
  const { workerDir, serverName, envInterface, dispatchModule } = options;
  const generated = join(workerDir, options.outDir ?? "src/generated");
  const scratch = mkdtempSync(join(tmpdir(), `${serverName}-`));
  try {
    const output = join(scratch, "mcp");
    execFileSync(
      "bun",
      [
        join(repository, "node_modules/openapi-mcp-generator/bin/openapi-mcp-generator.js"),
        "--input",
        join(workerDir, options.openapi ?? "openapi.yaml"),
        "--output",
        output,
        "--server-name",
        serverName,
        "--server-version",
        options.serverVersion ?? "1.0.0",
        "--transport",
        "cloudflare-worker",
        "--inbound-auth",
        "bearer",
        ...(options.outputSchema ? ["--output-schema"] : []),
        ...(options.baseUrl ? ["--base-url", options.baseUrl] : []),
      ],
      { stdio: "inherit" },
    );
    mkdirSync(generated, { recursive: true });
    const files = ["index.ts", "tools.ts", "upstream-auth.ts", "adapter.ts"];
    for (const file of files) {
      let source =
        file === "adapter.ts" ? ADAPTER_SOURCE : readFileSync(join(output, "src", file), "utf8");
      if (file === "index.ts")
        source = routeOutbound(compactJson(stripPlayground(source)), envInterface, dispatchModule);
      writeFileSync(join(generated, file), source);
    }
    rmSync(join(generated, "playground.ts"), { force: true });
    execFileSync(
      join(repository, "node_modules/.bin/vp"),
      ["fmt", ...files.map((file) => join(generated, file))],
      { cwd: repository, stdio: "inherit" },
    );
    return generated;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
