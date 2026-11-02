import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkerServer } from "./config";
import type { AdapterResponse } from "./adapter";
import { ensureGeneratedPath, mirrorSource } from "./source";

/** Build and run an adapter with fake bindings before allowing any cloud mutation. */
export function verifyAdapter(server: WorkerServer, root: string, adapter: AdapterResponse) {
  const temp = mkdtempSync(join(tmpdir(), "mcp-adapter-check-"));
  try {
    const project = join(temp, "project");
    mirrorSource(root, project);
    for (const file of adapter.files) {
      const dest = ensureGeneratedPath(project, file.path);
      if (existsSync(dest)) throw new Error("Adapter would overwrite a source file: " + file.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.content);
    }
    const packagePath = join(project, "package.json");
    const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
    pkg.type = "module";
    pkg.private = true;
    delete pkg.scripts;
    pkg.dependencies = {
      ...pkg.dependencies,
      ...adapter.dependencies,
      agents: "0.32.0",
      "@modelcontextprotocol/server": "2.4.0",
      zod: adapter.dependencies.zod ?? pkg.dependencies?.zod ?? "4.6.5",
    };
    pkg.devDependencies = {
      ...pkg.devDependencies,
      cf: "1.0.0-beta.26",
      "@cloudflare/vite-plugin": "2.0.0-beta.v.9",
      vite: "8.3.5",
    };
    writeFileSync(packagePath, JSON.stringify(pkg, null, 2));
    const fakeBindings = Object.fromEntries(
      Object.keys(server.worker.secrets).map((name) => [
        name,
        `test-${name.toLowerCase()}-not-a-real-secret`,
      ]),
    );
    const bindings = {
      ...fakeBindings,
      ...server.worker.vars,
      MCP_UPSTREAM_TOKEN: "adapter-test-token-0123456789-0123456789",
    };
    const worker = {
      name: server.worker.name,
      entrypoint: "./" + adapter.entrypoint,
      compatibilityDate: server.worker.compatibilityDate,
      compatibilityFlags: server.worker.compatibilityFlags,
      workersDev: true,
      observability: { enabled: true },
      env: Object.fromEntries(
        Object.entries(server.worker.vars ?? {}).map(([name, value]) => [
          name,
          { type: "text", value },
        ]),
      ),
    };
    writeFileSync(
      join(project, "cloudflare.config.ts"),
      `import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: ${JSON.stringify(worker)} });\n`,
    );
    writeFileSync(
      join(project, "vite.config.ts"),
      `import { cloudflare } from "@cloudflare/vite-plugin";\nimport { defineConfig } from "vite";\nimport { inlineStaticJsonRequires } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../../scripts/vite-static-json.mjs")).href)};\nexport default defineConfig({ plugins: [inlineStaticJsonRequires(process.cwd()), cloudflare()] });\n`,
    );
    const bin = join(temp, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "bunx"), '#!/bin/sh\nexec bun x "$@"\n', { mode: 0o755 });
    const env = {
      PATH: `${bin}:${process.env.PATH || ""}`,
      HOME: process.env.HOME || "",
      TMPDIR: temp,
      BUN_INSTALL_CACHE_DIR: join(temp, "bun-cache"),
      npm_config_cache: join(temp, "npm-cache"),
    };
    const opts = {
      cwd: project,
      env,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: "pipe" as const,
    };
    try {
      execFileSync("bun", ["install", "--ignore-scripts", "--no-save"], opts);
      execFileSync(
        resolve(import.meta.dir, "../../node_modules/.bin/cf"),
        ["deploy", "--dry-run"],
        opts,
      );
      execFileSync(
        resolve(import.meta.dir, "../../node_modules/.bin/cf"),
        ["deploy", "--prebuilt", "--mode", "production", "--dry-run"],
        opts,
      );
      const candidateRoot = join(temp, "candidate");
      mkdirSync(join(candidateRoot, ".cloudflare"), { recursive: true });
      cpSync(join(project, ".cloudflare/output"), join(candidateRoot, ".cloudflare/output"), {
        recursive: true,
      });
      const referencePath = join(project, "src/__mcp_reference__/worker.ts");
      if (existsSync(referencePath)) throw new Error("Reference path already exists");
      mkdirSync(dirname(referencePath), { recursive: true });
      let importPath = relative(dirname(referencePath), resolve(project, adapter.reference.module))
        .split("\\")
        .join("/");
      if (!importPath.startsWith(".")) importPath = "./" + importPath;
      const sourceImport = `import * as source from ${JSON.stringify(importPath)};`;
      const args = JSON.stringify(JSON.parse(adapter.reference.argumentsJson));
      const common = `${sourceImport}\nconst args=${args};\nfunction bind(v,env){if(Array.isArray(v))return v.map(x=>bind(x,env));if(v&&typeof v==='object'){if(Object.keys(v).length===1&&v.$runtime==='fetch')return globalThis.fetch.bind(globalThis);if(Object.keys(v).length===1&&typeof v.$binding==='string'){if(!(v.$binding in env))throw new Error('Missing reference binding '+v.$binding);return env[v.$binding]}return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,bind(x,env)]))}return v}\nconst make=env=>source[${JSON.stringify(adapter.reference.factory)}](...bind(args,env));\n`;
      const transport =
        adapter.reference.sdk === "v1"
          ? `import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";\n${common}export default {async fetch(req,env){if(req.headers.get('authorization')!=='Bearer '+env.MCP_UPSTREAM_TOKEN)return new Response('Unauthorized',{status:401});const server=await make(env);const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined});await server.connect(transport);return transport.handleRequest(req)}};\n`
          : `import { createMcpHandler } from "agents/mcp/server";\n${common}export default {fetch(req,env,ctx){if(req.headers.get('authorization')!=='Bearer '+env.MCP_UPSTREAM_TOKEN)return new Response('Unauthorized',{status:401});return createMcpHandler(()=>make(env))(req,env,ctx)}};\n`;
      writeFileSync(referencePath, transport, { flag: "wx" });
      writeFileSync(
        join(project, "cloudflare.config.ts"),
        `import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: ${JSON.stringify({ ...worker, entrypoint: "./src/__mcp_reference__/worker.ts" })} });\n`,
      );
      execFileSync(
        resolve(import.meta.dir, "../../node_modules/.bin/cf"),
        ["deploy", "--dry-run"],
        opts,
      );
      execFileSync(
        "node",
        [
          resolve(import.meta.dir, "../../scripts/check-adapter.mjs"),
          candidateRoot,
          server.worker.path,
          JSON.stringify(bindings),
          JSON.stringify(adapter.smoke),
          project,
        ],
        opts,
      );
    } catch (error: any) {
      const detail = [error?.stderr?.toString?.(), error?.stdout?.toString?.(), error?.message]
        .filter(Boolean)
        .join("\n");
      const location = detail.match(/\bindex\.js:(\d+):\d+/);
      let excerpt = "";
      const bundle = join(project, ".cloudflare/output/v0/workers/default/bundle/index.js");
      if (location && existsSync(bundle)) {
        const lines = readFileSync(bundle, "utf8").split("\n");
        const line = Number(location[1]) - 1;
        excerpt = `\nBuilt bundle around failing line:\n${lines
          .slice(Math.max(0, line - 3), line + 4)
          .join("\n")
          .slice(0, 1500)}`;
      }
      throw new Error("Adapter verification failed: " + detail.slice(-2500) + excerpt);
    }
    const output = join(root, ".cloudflare/output");
    if (existsSync(output)) throw new Error("Build output already exists");
    mkdirSync(dirname(output), { recursive: true });
    cpSync(join(temp, "candidate/.cloudflare/output"), output, {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
