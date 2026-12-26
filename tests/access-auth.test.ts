import { describe, expect, mock, test } from "bun:test";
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

// An Access application covers these Workers. Each one also refuses a request without its context.
mock.module("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));
test.each([
  "bring/src/index",
  "dhl/src/gateway",
  "imtakt-plus/src/index",
  "mediathek/src/index",
  "nextbike/src/index",
  "offers/src/index",
  "pocket-casts/src/worker",
  "splitwise/src/index",
  "yt-dlp/src/worker",
])("%s refuses requests without Access context", async (entrypoint) => {
  const { default: worker } = await import(`../workers/${entrypoint}`);
  const env = new Proxy({}, { get: (_, name) => expect.unreachable(`env.${String(name)}`) });
  expect((await worker.fetch(req(), env, {})).status).toBe(401);
});
