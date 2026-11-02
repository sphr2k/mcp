import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("checks the built Worker with fake auth and mock-only outbound requests", () => {
  const root = mkdtempSync(join(tmpdir(), "adapter-smoke-test-"));
  const referenceRoot = mkdtempSync(join(tmpdir(), "adapter-reference-test-"));
  try {
    const worker = join(root, ".cloudflare/output/v0/workers/default");
    mkdirSync(join(worker, "bundle"), { recursive: true });
    writeFileSync(
      join(root, ".cloudflare/output/v0/config.json"),
      JSON.stringify({ buildContext: { isPreview: false } }),
    );
    writeFileSync(
      join(worker, "worker.config.json"),
      JSON.stringify({
        name: "probe",
        compatibilityDate: "2026-10-27",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          type: "complete",
          mainModule: "index.js",
          modules: { "index.js": { type: "esm" } },
        },
      }),
    );
    writeFileSync(
      join(worker, "bundle/index.js"),
      `export default {async fetch(req,env) {
      if (req.headers.get('authorization') !== 'Bearer '+env.MCP_UPSTREAM_TOKEN) return new Response('',{status:401});
      const message=await req.json();let result;
      if(message.method==='initialize') result={serverInfo:{name:'probe',version:'1'}};
      if(message.method==='tools/list') result={tools:[{name:'ping',inputSchema:{type:'object',properties:{}}}]};
      if(message.method==='tools/call') {const response=await fetch('https://example.test/mock');const body=await response.json();result={content:[{type:'text',text:body.message}]};}
      return Response.json({jsonrpc:'2.0',id:message.id,result});
    }}`,
    );
    const script = resolve(import.meta.dir, "../scripts/check-adapter.mjs");
    cpSync(join(root, ".cloudflare"), join(referenceRoot, ".cloudflare"), { recursive: true });
    const smoke = {
      tool: "ping",
      argumentsJson: "{}",
      expectedText: "pong",
      expectedTools: ["ping"],
      responses: [{ method: "GET", path: "/mock", status: 200, bodyJson: '{"message":"pong"}' }],
    };
    const run = (spec) =>
      execFileSync("node", [script, root, "/mcp", "{}", JSON.stringify(spec), referenceRoot], {
        timeout: 30_000,
        stdio: "pipe",
      });
    expect(run(smoke).toString()).toContain("verification passed");
    expect(() => run({ ...smoke, expectedTools: ["other"] })).toThrow();
    expect(() => run({ ...smoke, responses: [] })).toThrow();
    const referenceScript = join(
      referenceRoot,
      ".cloudflare/output/v0/workers/default/bundle/index.js",
    );
    writeFileSync(
      referenceScript,
      readFileSync(referenceScript, "utf8").replace(
        "properties:{}",
        "properties:{changed:{type:'string'}}",
      ),
    );
    expect(() => run(smoke)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(referenceRoot, { recursive: true, force: true });
  }
}, 120_000);
