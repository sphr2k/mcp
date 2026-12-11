import { expect, test } from "bun:test";
import { createWorker } from "./index";

const env = {
  GMAIL_OAUTH_CLIENT_ID: "fake-client",
  GMAIL_OAUTH_CLIENT_SECRET: "fake-secret",
  GMAIL_OAUTH_REFRESH_TOKEN: "fake-refresh",
};
const token = { access_token: "fake-token", token_type: "Bearer", expires_in: 3600 };
const apiUrl = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters";

function request(method: string, params: object) {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer caller-value",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

function call(worker: ReturnType<typeof createWorker>, name: string, args: object = {}) {
  return worker.fetch(request("tools/call", { name, arguments: args }), env, { access: {} });
}

test("Access is required; tool discovery needs no Google credentials or network", async () => {
  const worker = createWorker(async () => {
    throw new Error("unexpected network");
  });
  expect((await worker.fetch(request("tools/list", {}), {}, {})).status).toBe(401);
  const r = await worker.fetch(request("tools/list", {}), {}, { access: {} });
  const result = await r.text();
  for (const name of ["list", "get", "create", "delete"]) {
    expect(result).toContain(name + "_gmail_filter");
  }
  expect(result).toContain('"destructiveHint":true');
});

test("Gmail operations only use the authorized mailbox; a refresh is reused", async () => {
  const seen: Array<{ url: string; method?: string; body: RequestInit["body"] }> = [];
  const worker = createWorker(async (url, init) => {
    seen.push({ url, method: init?.method, body: init?.body });
    if (url === "https://oauth2.googleapis.com/token") {
      const body = init?.body as URLSearchParams;
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("fake-refresh");
      return Response.json(token);
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-token");
    expect(init?.redirect).toBe("error");
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ id: "test_filter" });
  });
  const rule = { criteria: { from: "sender@example.com" }, action: { removeLabelIds: ["INBOX"] } };
  expect(await (await call(worker, "list_gmail_filters")).text()).toContain("test_filter");
  expect(await (await call(worker, "create_gmail_filter", { requestBody: rule })).text()).toContain(
    "test_filter",
  );
  expect(await (await call(worker, "get_gmail_filter", { id: "test_filter" })).text()).toContain(
    "test_filter",
  );
  expect(await (await call(worker, "delete_gmail_filter", { id: "test_filter" })).text()).toContain(
    "deleted",
  );
  expect(seen.map(({ url, method }) => [url, method])).toEqual([
    ["https://oauth2.googleapis.com/token", "POST"],
    [apiUrl, "GET"],
    [apiUrl, "POST"],
    [apiUrl + "/test_filter", "GET"],
    [apiUrl + "/test_filter", "DELETE"],
  ]);
  expect(JSON.parse(seen[2].body as string)).toEqual(rule);
});

test("forwarding, TRASH, invalid IDs and unrecognized tools never reach Google", async () => {
  let calls = 0;
  const worker = createWorker(async () => {
    calls++;
    throw new Error("unexpected network");
  });
  for (const action of [
    { forward: "private@example.com" },
    { addLabelIds: ["TRASH"] },
    {},
    { addLabelIds: [] },
  ]) {
    const r = await call(worker, "create_gmail_filter", {
      requestBody: { criteria: { query: "test" }, action },
    });
    expect(await r.text()).toContain('"isError":true');
  }
  expect(await (await call(worker, "delete_gmail_filter", { id: "../messages" })).text()).toContain(
    '"isError":true',
  );
  expect(await (await call(worker, "delete_message")).text()).toContain('"isError":true');
  expect(calls).toBe(0);
});

test("OAuth and Gmail errors redact response bodies and do not retry mutations", async () => {
  let google = 0;
  const credsFail = createWorker(async () => new Response("secret-response-body", { status: 400 }));
  const authError = await (await call(credsFail, "list_gmail_filters")).text();
  expect(authError).toContain("OAuth refresh failed");
  expect(authError).not.toContain("secret-response-body");
  const gmailFail = createWorker(async (url) => {
    if (url === "https://oauth2.googleapis.com/token") return Response.json(token);
    google++;
    return new Response("secret-response-body", { status: 401 });
  });
  const result = await (await call(gmailFail, "delete_gmail_filter", { id: "test_filter" })).text();
  expect(result).toContain("HTTP 401");
  expect(result).not.toContain("secret-response-body");
  expect(google).toBe(1);
});
