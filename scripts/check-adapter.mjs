import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const [root, path, bindingsJson, smokeJson, referenceRoot] = process.argv.slice(2);
if (!root || !path || !bindingsJson || !smokeJson || !referenceRoot)
  throw new Error("Missing adapter verification arguments");
const smoke = JSON.parse(smokeJson);
const bindings = JSON.parse(bindingsJson);
const types = {
  esm: "ESModule",
  cjs: "CommonJS",
  data: "Data",
  text: "Text",
  wasm: "CompiledWasm",
};

async function start(root) {
  const output = await readBuildOutput(root);
  const worker = output.workers.default;
  const manifest = worker.config.manifest;
  if (!worker.bundleDir || !manifest) throw new Error("Worker build has no module manifest");
  const names = [
    manifest.mainModule,
    ...Object.keys(manifest.modules).filter((n) => n !== manifest.mainModule),
  ];
  const originalModules = await Promise.all(
    names
      .filter((name) => manifest.modules[name].type !== "sourcemap")
      .map(async (name) => {
        const type = types[manifest.modules[name].type];
        if (!type)
          throw new Error(`Unsupported Worker module type: ${manifest.modules[name].type}`);
        return {
          type,
          path: join(worker.bundleDir, name),
          contents: await readFile(join(worker.bundleDir, name)),
        };
      }),
  );
  // This wrapper exists only in Miniflare verification, never in production.
  // It injects Access runtime context for authenticated smoke calls and leaves
  // all unauthenticated calls unchanged.
  const main = manifest.mainModule;
  const renamedMain = "__adapter_original_main.mjs";
  const modules = originalModules.map((module) =>
    module.path === join(worker.bundleDir, main)
      ? { ...module, path: join(worker.bundleDir, renamedMain) }
      : module,
  );
  modules.unshift({
    type: "ESModule",
    path: join(worker.bundleDir, main),
    contents: `import original from './${renamedMain}';
export default { fetch(req,env,ctx) {
  const trusted = req.headers.get('x-adapter-verifier-access') === 'yes';
  return original.fetch(req,env,trusted ? { ...ctx, access: { aud: 'test-only' } } : ctx);
} };`,
  });
  const stats = { outbound: 0, unexpected: 0 };
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: worker.config.name,
          modules,
          modulesRoot: worker.bundleDir,
          compatibilityDate: worker.config.compatibilityDate,
          compatibilityFlags: worker.config.compatibilityFlags,
          bindings,
          outboundService: (request) => {
            stats.outbound++;
            const match = smoke.responses.find(
              (item) =>
                item.method === request.method && item.path === new URL(request.url).pathname,
            );
            if (!match) {
              stats.unexpected++;
              return new Response("Unexpected outbound request", { status: 503 });
            }
            return new Response(match.bodyJson, {
              status: match.status,
              headers: { "content-type": "application/json" },
            });
          },
        },
      ],
    }),
  );
  return { runtime, stats };
}

const url = `http://localhost${path}`;
async function request(runtime, method, params, id) {
  const response = await runtime.dispatchFetch(url, {
    method: "POST",
    headers: {
      "x-adapter-verifier-access": "yes",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const body = await response.text();
  const event = body.split("\n").find((line) => line.startsWith("data: "));
  const message = JSON.parse(event ? event.slice(6) : body);
  if (!response.ok || message.error || !message.result)
    throw new Error(`${method} failed: ${body.slice(0, 600)}`);
  return message.result;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}
const candidate = await start(root);
let reference;
try {
  reference = await start(referenceRoot);
  for (const authorization of [undefined, "Bearer wrong"]) {
    const response = await candidate.runtime.dispatchFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
    });
    if (response.status !== 401)
      throw new Error(`Expected 401 without trusted Access context, got ${response.status}`);
  }
  const init = {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "adapter-verifier", version: "1" },
  };
  await Promise.all([
    request(candidate.runtime, "initialize", init, 1),
    request(reference.runtime, "initialize", init, 1),
  ]);
  const [actual, original] = await Promise.all([
    request(candidate.runtime, "tools/list", {}, 2),
    request(reference.runtime, "tools/list", {}, 2),
  ]);
  for (const result of [actual, original]) {
    if (
      !Array.isArray(result.tools) ||
      result.tools.length === 0 ||
      result.tools.some(
        (t) => typeof t.name !== "string" || !t.inputSchema || typeof t.inputSchema !== "object",
      )
    )
      throw new Error("Server returned no valid tools");
    if (new Set(result.tools.map((t) => t.name)).size !== result.tools.length)
      throw new Error("Duplicate tool names");
  }
  if (candidate.stats.outbound || reference.stats.outbound)
    throw new Error("Outbound request during initialization or tool listing");
  const relevant = (tools) =>
    tools
      .map(({ name, inputSchema, annotations }) => ({
        name,
        inputSchema,
        annotations: annotations ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  if (
    JSON.stringify(canonical(relevant(actual.tools))) !==
    JSON.stringify(canonical(relevant(original.tools)))
  )
    throw new Error("Tool names, input schemas, or annotations differ from the original factory");
  if (
    JSON.stringify(actual.tools.map((t) => t.name).sort()) !==
    JSON.stringify([...smoke.expectedTools].sort())
  )
    throw new Error("Tool names differ from the declared source inventory");
  const params = { name: smoke.tool, arguments: JSON.parse(smoke.argumentsJson) };
  const [actualCall, originalCall] = await Promise.all([
    request(candidate.runtime, "tools/call", params, 3),
    request(reference.runtime, "tools/call", params, 3),
  ]);
  if (candidate.stats.unexpected || reference.stats.unexpected)
    throw new Error("Unexpected outbound request during tool call");
  if (
    actualCall.isError ||
    originalCall.isError ||
    !JSON.stringify(actualCall).includes(smoke.expectedText)
  )
    throw new Error(
      `Tool call did not return expected ${JSON.stringify(smoke.expectedText)}. Adapter: ${JSON.stringify(actualCall)}; original: ${JSON.stringify(originalCall)}`,
    );
  if (JSON.stringify(canonical(actualCall)) !== JSON.stringify(canonical(originalCall)))
    throw new Error(
      `Tool result differs from the original factory. Adapter: ${JSON.stringify(actualCall)}; original: ${JSON.stringify(originalCall)}`,
    );
  console.log(`Adapter MCP verification passed (${actual.tools.length} tools)`);
} finally {
  await candidate.runtime.dispose();
  await reference?.runtime.dispose();
}
