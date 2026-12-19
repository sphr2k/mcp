import { describe, expect, test } from "bun:test";
import bring from "../workers/bring/src/index";
import offers from "../workers/offers/src/index";
import dhl from "../workers/dhl/src/gateway";

const context = { access: { aud: "mcp-portal-access" } };
const route = "https://fixture.example.workers.dev/mcp";
function req(headers: Record<string, string> = {}): Request {
  return new Request(route, {
    method: "POST",
    headers: {
      host: "fixture.example.workers.dev",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

describe("Cloudflare Access is the sole upstream MCP ingress authority", () => {
  test("Bring refuses forged service token headers without runtime Access context", async () => {
    const input = req({ "CF-Access-Client-Id": "fake", Authorization: "Bearer old-token" });
    const result = await bring.fetch(input, { BRING_CREDENTIALS: "{}" }, {} as never);
    expect(result.status).toBe(401);
  });
  test("Bring accesses credential checks only after trusted Access context", async () => {
    const result = await bring.fetch(req(), { BRING_CREDENTIALS: "{}" }, context);
    expect(result.status).toBe(503);
  });
  test("Offers refuses forged Access JWT header without runtime Access context", async () => {
    const input = req({ "CF-Access-Jwt-Assertion": "fake", Authorization: "Bearer old-token" });
    const result = await offers.fetch(
      input,
      { UPSTREAM: {} as never, CACHE: {} as never },
      {} as never,
    );
    expect(result.status).toBe(401);
  });
  test("Offers serves MCP tools/list after trusted Access context", async () => {
    const result = await offers.fetch(
      req(),
      { UPSTREAM: {} as never, CACHE: {} as never },
      context as never,
    );
    expect(result.status).toBe(200);
    expect(await result.text()).toContain("search_all_offers");
  });
  test("DHL rejects bearer-only calls and accepts Access context", async () => {
    const noAccess = await dhl.fetch(req({ Authorization: "Bearer old-token" }), {}, {} as never);
    expect(noAccess.status).toBe(401);
    const authenticated = await dhl.fetch(req(), {}, context);
    expect(authenticated.status).toBe(200);
    expect(await authenticated.text()).toContain("getTrackingShipment");
  });
});

test("the native deployment wrapper forwards Cron events but still gates HTTP", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadConfig } = await import("../src/cli/config");
  const { prepareBuild } = await import("../src/cli/reconcile");
  const { config } = loadConfig("config/build.yaml");
  const server = config.servers.find(({ id }) => id === "pocket-casts");
  if (server?.deployment !== "managed") throw new Error("Missing test Worker configuration");
  const path = await mkdtemp(join(tmpdir(), "gateway-cron-"));
  try {
    await Bun.write(join(path, "package.json"), '{"type":"module","private":true}');
    await Bun.write(
      join(path, server.worker.entrypoint),
      `
      export class TranscriptIndex {}
      export class Resolver {}
      export default {
        fetch() { return new Response("upstream"); },
        scheduled(controller, env, ctx) { return [controller, env, ctx]; },
      };
    `,
    );
    server.worker.containers = {
      RESOLVER: {
        name: "fixture-resolver",
        className: "Resolver",
        dockerfile: "Dockerfile",
        instanceType: "lite",
      },
    };
    const { entrypoint } = prepareBuild(server, { path, fingerprint: "fixture", cleanup() {} });
    const { default: worker, TranscriptIndex, Resolver } = await import(join(path, entrypoint));
    expect(Resolver.name).toBe("Resolver");
    expect(TranscriptIndex.name).toBe("TranscriptIndex");
    const controller = { cron: "0 5 * * MON" };
    const env = { HISTORY: {} };
    const ctx = {};
    expect(await worker.scheduled(controller, env, ctx)).toEqual([controller, env, ctx]);
    expect((await worker.fetch(req(), env, ctx)).status).toBe(401);
    expect(await (await worker.fetch(req(), env, context)).text()).toBe("upstream");
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}, 30_000);
