import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Generate in isolation; never forward credentials or generator diagnostics to the terminal. */
export function generateOpenApiWorker(id: string, spec: string) {
  const temp = mkdtempSync(join(tmpdir(), "mcp-openapi-"));
  const output = join(temp, "worker");
  try {
    let input = spec;
    if (/^https?:\/\//i.test(spec)) {
      const url = new URL(spec);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
        throw new Error("OpenAPI URL must be HTTPS without credentials, query or fragment");
    } else input = resolve(spec);
    if (!input.startsWith("https://") && !existsSync(input))
      throw new Error("OpenAPI file not found");
    try {
      execFileSync(
        process.execPath,
        [
          resolve(
            import.meta.dir,
            "../../node_modules/openapi-mcp-generator/bin/openapi-mcp-generator.js",
          ),
          "--input",
          input,
          "--output",
          output,
          "--server-name",
          id,
          "--server-version",
          "1.0.0",
          "--transport",
          "cloudflare-worker",
          "--inbound-auth",
          "bearer",
        ],
        {
          stdio: "pipe",
          timeout: 120_000,
          env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
        },
      );
    } catch {
      throw new Error(
        "OpenAPI generation failed; check that the specification is valid OpenAPI 3 and has an unambiguous server URL",
      );
    }
    const example = readFileSync(join(output, ".dev.vars.example"), "utf8");
    const secrets = [...example.matchAll(/^# ([A-Z_][A-Z0-9_]*)="\.\.\."$/gm)]
      .map((match) => match[1])
      .filter(
        (name) =>
          !["MCP_AUTH_TOKEN", "MCP_AUTH_TOKENS", "MCP_ALLOW_MISSING_CREDENTIALS"].includes(name) &&
          !name.endsWith("_TOKEN_URL"),
      );
    writeFileSync(
      join(output, "src/gateway.ts"),
      `import worker from "./index";\nexport default {\n  fetch(request: Request, env: Record<string, string>) {\n    return worker.fetch(request, { ...env, MCP_AUTH_TOKEN: env.MCP_UPSTREAM_TOKEN, MCP_AUTH_TOKENS: undefined, MCP_PLAYGROUND: "off" });\n  },\n};\n`,
    );
    execFileSync("bun", ["install", "--ignore-scripts"], {
      cwd: output,
      stdio: "pipe",
      timeout: 120_000,
    });
    rmSync(join(output, "node_modules"), { recursive: true, force: true });
    return {
      output,
      secrets: [...new Set(secrets)],
      cleanup: () => rmSync(temp, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}
