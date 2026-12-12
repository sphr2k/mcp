import { afterEach, expect, test } from "bun:test";
import { dispatch } from "./src/api";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const allowed = new URL(
  "https://api-eu.dhl.com/track/shipments?trackingNumber=00340434292135100186",
);

function mockFetch(respond: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return calls;
}

test("passes an allowed call with the API key header, manual redirect and timeout signal", async () => {
  const calls = mockFetch(() => new Response('{"shipments":[]}', { status: 200 }));
  const response = await dispatch({}, allowed, {
    method: "GET",
    headers: { "DHL-API-Key": "key-123" },
  });
  expect(response.status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(allowed.toString());
  expect(new Headers(calls[0]!.init.headers).get("DHL-API-Key")).toBe("key-123");
  expect(calls[0]!.init.redirect).toBe("manual");
  expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
});

test("turns a redirect into an error without leaking the response or the key", async () => {
  mockFetch(
    () =>
      new Response("secret body", { status: 302, headers: { location: "https://evil.example/" } }),
  );
  const error = await dispatch({}, allowed, {
    method: "GET",
    headers: { "DHL-API-Key": "key-123" },
  }).catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain("302");
  expect(message).not.toContain("key-123");
  expect(message).not.toContain("secret body");
  expect(message).not.toContain("evil.example");
});

test.each([
  ["another host", "https://evil.example/track/shipments?trackingNumber=1"],
  ["the sandbox host", "https://api-sandbox.dhl.com/track/shipments?trackingNumber=1"],
  ["plain http", "http://api-eu.dhl.com/track/shipments?trackingNumber=1"],
  ["an undeclared path", "https://api-eu.dhl.com/track/other?trackingNumber=1"],
  ["a path outside the base", "https://api-eu.dhl.com/other/shipments?trackingNumber=1"],
  ["an undeclared query parameter", "https://api-eu.dhl.com/track/shipments?trackingNumber=1&x=1"],
  ["embedded credentials", "https://user:pw@api-eu.dhl.com/track/shipments?trackingNumber=1"],
])("refuses %s without calling upstream", async (_name, url) => {
  const calls = mockFetch(() => new Response("{}"));
  await expect(dispatch({}, new URL(url), { method: "GET" })).rejects.toThrow(
    "Unsupported DHL API request.",
  );
  expect(calls).toHaveLength(0);
});

test("refuses a method the spec does not declare", async () => {
  const calls = mockFetch(() => new Response("{}"));
  await expect(dispatch({}, allowed, { method: "POST" })).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
