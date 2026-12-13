import { expect, test } from "bun:test";
import type { Fetch } from "./gmail";
import { createWorker, type Env } from "./index";

const origin = "https://mcp-gmail-filters.example.workers.dev";
const redirectUri = "https://client.example/callback";
const filtersUrl = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters";
const gmailScope = "https://www.googleapis.com/auth/gmail.settings.filters";

/** In-memory KV with the subset the OAuth provider uses. */
function memoryKv() {
  const data = new Map<string, { value: string; metadata?: unknown }>();
  return {
    async get(key: string, type?: string | { type?: string }) {
      const entry = data.get(key);
      if (!entry) return null;
      const kind = typeof type === "string" ? type : type?.type;
      return kind === "json" ? JSON.parse(entry.value) : entry.value;
    },
    async getWithMetadata(key: string, type?: string | { type?: string }) {
      const entry = data.get(key);
      if (!entry) return { value: null, metadata: null };
      const kind = typeof type === "string" ? type : type?.type;
      return {
        value: kind === "json" ? JSON.parse(entry.value) : entry.value,
        metadata: entry.metadata ?? null,
      };
    },
    async put(key: string, value: string, options?: { metadata?: unknown }) {
      data.set(key, { value, metadata: options?.metadata });
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list(options?: { prefix?: string }) {
      const keys = [...data.keys()]
        .filter((name) => !options?.prefix || name.startsWith(options.prefix))
        .map((name) => ({ name, metadata: data.get(name)?.metadata }));
      return { keys, list_complete: true, cursor: "" };
    },
  };
}

interface Google {
  email?: string;
  refreshToken?: string | null;
  refreshError?: string;
  scope?: string;
  scriptCode?: string;
}

/** Fake Google and Gmail endpoints; records calls without real network. */
function fakeGoogle(google: Google) {
  const seen: Array<{ url: string; method?: string; auth?: string | null; body?: string }> = [];
  let issued = 0;
  const fetcher: Fetch = async (url, init) => {
    const body = init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
    seen.push({
      url,
      method: init?.method,
      auth: new Headers(init?.headers).get("authorization"),
      body,
    });
    expect(init?.redirect).toBe("manual");
    if (url === "https://oauth2.googleapis.com/token") {
      const params = init?.body as URLSearchParams;
      expect(params.get("client_secret")).toBe("google-secret");
      if (params.get("grant_type") === "refresh_token" && google.refreshError)
        return Response.json({ error: google.refreshError }, { status: 400 });
      issued++;
      return Response.json({
        access_token: "google-access-" + issued,
        token_type: "Bearer",
        expires_in: 3599,
        scope:
          google.scope ?? `openid ${gmailScope} https://www.googleapis.com/auth/userinfo.email`,
        ...(params.get("grant_type") === "authorization_code" && google.refreshToken !== null
          ? { refresh_token: google.refreshToken ?? "google-refresh" }
          : {}),
      });
    }
    if (url === "https://openidconnect.googleapis.com/v1/userinfo")
      return Response.json({ email: google.email ?? "Owner@Example.com", email_verified: true });
    if (url === "https://oauth2.googleapis.com/revoke") return new Response(null, { status: 200 });
    if (url.startsWith(filtersUrl)) {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (init?.method === "POST") return Response.json({ id: "new_filter" });
      if (url !== filtersUrl) return Response.json({ id: url.slice(filtersUrl.length + 1) });
      return Response.json({ filter: [{ id: "test_filter" }] });
    }
    if (
      url.startsWith("https://script.googleapis.com/v1/") ||
      url.startsWith("https://www.googleapis.com/drive/v3/files")
    ) {
      seen[seen.length - 1].body = typeof init?.body === "string" ? init.body : undefined;
      if (
        google.scriptCode &&
        url === "https://script.googleapis.com/v1/projects/fixture-script/content"
      ) {
        return Response.json({
          files: [{ name: "Code", type: "SERVER_JS", source: google.scriptCode }],
        });
      }
      return Response.json({ upstream: url, method: init?.method ?? "GET" });
    }
    throw new Error("unexpected network: " + url);
  };
  return { fetcher, seen };
}

function setup(google: Google = {}, overrides: Partial<Env> = {}) {
  const { fetcher, seen } = fakeGoogle(google);
  // The generated MCP server reaches Gmail through the global fetch.
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) =>
    fetcher(String(url), init)) as typeof fetch;
  const worker = createWorker(fetcher);
  const env = {
    OAUTH_KV: memoryKv(),
    GOOGLE_OAUTH_CLIENT_ID: "google-client",
    GOOGLE_OAUTH_CLIENT_SECRET: "google-secret",
    ...overrides,
  } as unknown as Env;
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  const cookies = new Map<string, string>();
  async function send(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (cookies.size)
      headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    const response = await worker.fetch(new Request(origin + path, { ...init, headers }), env, ctx);
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const index = pair.indexOf("=");
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (/max-age=0/i.test(cookie) || value === "") cookies.delete(name);
      else cookies.set(name, value);
    }
    return response;
  }
  return { send, seen };
}

async function pkce() {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

/** Runs DCR, consent and the Google round trip; returns the client's callback URL. */
async function authorize({ send }: ReturnType<typeof setup>, withLabels = false) {
  const registration = await send("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(registration.status).toBe(201);
  const { client_id } = (await registration.json()) as { client_id: string };
  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: redirectUri,
    scope: "gmail.filters",
    state: "client-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: origin + "/mcp",
  });
  const consent = await send("/authorize?" + query);
  expect(consent.status).toBe(200);
  expect(consent.headers.get("x-frame-options")).toBe("DENY");
  const consentHtml = await consent.text();
  expect(consentHtml).toContain("Test client");
  expect(consentHtml).toContain("client.example");
  const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)![1];

  const toGoogle = await send("/authorize", {
    method: "POST",
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  expect(toGoogle.status).toBe(302);
  const google = new URL(toGoogle.headers.get("location")!);
  expect(google.origin + google.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  expect(google.searchParams.get("client_id")).toBe("google-client");
  expect(google.searchParams.get("redirect_uri")).toBe(origin + "/callback");
  // Filters plus Apps Script management; never mail access or a script's own scopes.
  expect(google.searchParams.get("scope")!.split(" ").sort()).toEqual(
    [
      "openid",
      "email",
      gmailScope,
      "https://www.googleapis.com/auth/script.projects",
      "https://www.googleapis.com/auth/script.processes",
      "https://www.googleapis.com/auth/drive.metadata.readonly",
      ...(withLabels ? ["https://www.googleapis.com/auth/gmail.labels"] : []),
    ].sort(),
  );
  // Only the requested scopes; earlier, broader grants are not carried over.
  expect(google.searchParams.has("include_granted_scopes")).toBe(false);
  expect(google.searchParams.get("access_type")).toBe("offline");
  expect(google.searchParams.get("prompt")).toBe("consent");
  expect(google.searchParams.has("login_hint")).toBe(false);
  expect(google.searchParams.get("scope")).toContain(gmailScope);
  expect(google.searchParams.get("code_challenge_method")).toBe("S256");

  const callback = await send(
    "/callback?" +
      new URLSearchParams({ code: "google-code", state: google.searchParams.get("state")! }),
  );
  return { callback, client_id, verifier };
}

function mcp(token: string | undefined, method: string, params: object = {}) {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  };
}

async function tokens(send: ReturnType<typeof setup>["send"], body: Record<string, string>) {
  const response = await send("/oauth/token", { method: "POST", body: new URLSearchParams(body) });
  return { status: response.status, json: (await response.json()) as Record<string, string> };
}

test("an unauthenticated MCP request is challenged with resource metadata", async () => {
  const { send, seen } = setup();
  const response = await send("/mcp", mcp(undefined, "tools/list"));
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
  const metadata = await send("/.well-known/oauth-protected-resource/mcp");
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toMatchObject({
    resource: origin + "/mcp",
    authorization_servers: [origin],
  });
  expect(seen).toEqual([]);
});

test("a Google account connects, calls tools and refreshes through Google", async () => {
  const flow = setup();
  const { callback, client_id, verifier } = await authorize(flow);
  expect(callback.status).toBe(302);
  const back = new URL(callback.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(redirectUri);
  expect(back.searchParams.get("state")).toBe("client-state");

  const issued = await tokens(flow.send, {
    grant_type: "authorization_code",
    code: back.searchParams.get("code")!,
    redirect_uri: redirectUri,
    client_id,
    code_verifier: verifier,
    resource: origin + "/mcp",
  });
  expect(issued.status).toBe(200);
  expect(Number(issued.json.expires_in)).toBeLessThan(3600);
  expect(issued.json.refresh_token).toBeString();

  const list = await flow.send("/mcp", mcp(issued.json.access_token, "tools/list"));
  expect(list.status).toBe(200);
  const tools = await list.text();
  expect(tools).toContain("delete_gmail_filter");
  expect(tools).toContain("replace_gmail_filter");
  const call = await flow.send(
    "/mcp",
    mcp(issued.json.access_token, "tools/call", {
      name: "list_gmail_filters",
      arguments: { userId: "me" },
    }),
  );
  expect(await call.text()).toContain("test_filter");
  expect(flow.seen.find((s) => s.url === filtersUrl)?.auth).toBe("Bearer google-access-1");

  const refreshed = await tokens(flow.send, {
    grant_type: "refresh_token",
    refresh_token: issued.json.refresh_token,
    client_id,
  });
  expect(refreshed.status).toBe(200);
  const after = await flow.send(
    "/mcp",
    mcp(refreshed.json.access_token, "tools/call", {
      name: "list_gmail_filters",
      arguments: { userId: "me" },
    }),
  );
  expect(after.status).toBe(200);
  expect(flow.seen.at(-1)?.auth).toBe("Bearer google-access-2");
  expect(flow.seen.find((s) => s.body?.includes("grant_type=refresh_token"))?.body).toContain(
    "refresh_token=google-refresh",
  );
});

test("the existing MCP uses its verified OAuth grant to read Desired Rules from Apps Script", async () => {
  const scriptCode = [
    'var BUILD = {"commit":"old"};',
    'var RULES = {"source":{"yaml_sha256":"test"},"managed_sha256":[],"rules":[{"name":"fixture-rule"}],"filters":[]};',
  ].join("\n");
  const flow = setup(
    { scriptCode },
    {
      GMAIL_RULES_OWNER: "owner@example.com",
      GMAIL_RULES_SCRIPT_ID: "fixture-script",
      GMAIL_RULES_PREVIEW_KEY: "a".repeat(32),
    },
  );
  const { callback, client_id, verifier } = await authorize(flow, true);
  const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
  const issued = await tokens(flow.send, {
    grant_type: "authorization_code",
    code,
    client_id,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: origin + "/mcp",
  });
  const response = await flow.send(
    "/mcp",
    mcp(issued.json.access_token, "tools/call", {
      name: "list_gmail_desired_rules",
      arguments: {},
    }),
  );
  expect(await response.text()).toContain("fixture-rule");
  expect(flow.seen.at(-1)).toMatchObject({
    url: "https://script.googleapis.com/v1/projects/fixture-script/content",
    auth: "Bearer google-access-1",
  });
});

test("missing Gmail consent or refresh token is refused", async () => {
  for (const google of [{ scope: "openid email" }, { refreshToken: null }]) {
    const flow = setup(google);
    const { callback } = await authorize(flow);
    expect(callback.status).toBe(403);
  }
});

test("a revoked Google grant ends the MCP grant so the client signs in again", async () => {
  const flow = setup({ refreshError: "invalid_grant" });
  const { callback, client_id, verifier } = await authorize(flow);
  const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
  const issued = await tokens(flow.send, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id,
    code_verifier: verifier,
    resource: origin + "/mcp",
  });
  const refreshed = await tokens(flow.send, {
    grant_type: "refresh_token",
    refresh_token: issued.json.refresh_token,
    client_id,
  });
  expect(refreshed.status).toBe(400);
  expect(refreshed.json.error).toBe("invalid_grant");
  const after = await flow.send("/mcp", mcp(issued.json.access_token, "tools/list"));
  expect(after.status).toBe(401);
});

test("filter writes keep the existing guardrails", async () => {
  const flow = setup();
  const { callback, client_id, verifier } = await authorize(flow);
  const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
  const { json } = await tokens(flow.send, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id,
    code_verifier: verifier,
    resource: origin + "/mcp",
  });
  const trash = await flow.send(
    "/mcp",
    mcp(json.access_token, "tools/call", {
      name: "create_gmail_filter",
      arguments: {
        userId: "me",
        requestBody: { criteria: { from: "a@example.com" }, action: { addLabelIds: ["TRASH"] } },
      },
    }),
  );
  expect(await trash.text()).toContain('"isError":true');
  expect(flow.seen.some((s) => s.url === filtersUrl && s.method === "POST")).toBe(false);
});

test("a redirect from Google is refused instead of followed", async () => {
  const { withoutRedirects } = await import("./gmail");
  const fetcher = withoutRedirects(
    async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
  );
  expect(fetcher("https://oauth2.googleapis.com/token")).rejects.toThrow("Unexpected redirect");
});

test("every Gmail upstream call carries a timeout signal", async () => {
  const { withoutRedirects } = await import("./gmail");
  let signal: AbortSignal | null | undefined;
  await withoutRedirects(async (_url, init) => {
    signal = init?.signal;
    return new Response("{}");
  })("https://gmail.googleapis.com/gmail/v1/users/me/labels");
  expect(signal).toBeInstanceOf(AbortSignal);
});

test("replace creates and reads back the new filter before deleting the old one", async () => {
  const { replaceFilter } = await import("./replace");
  const calls: string[] = [];
  const gmail = (async (_token: string, method: string, id?: string) => {
    calls.push(method + " " + (id ?? ""));
    if (method === "POST") return { id: "new_filter" };
    if (method === "DELETE") return { deleted: id };
    return { id, criteria: {}, action: {} };
  }) as Parameters<typeof replaceFilter>[0];
  const rule = { criteria: { from: "a@example.com" }, action: { addLabelIds: ["STARRED"] } };
  const result = await replaceFilter(gmail, "token", "old_filter", rule);
  expect(calls).toEqual(["GET old_filter", "POST ", "GET new_filter", "DELETE old_filter"]);
  expect(result).toMatchObject({ replaced: "old_filter", filter: { id: "new_filter" } });

  const failing = (async (_token: string, method: string, id?: string) => {
    if (method === "POST") return { id: "new_filter" };
    if (method === "DELETE") throw new Error("HTTP 500");
    return { id };
  }) as Parameters<typeof replaceFilter>[0];
  expect(replaceFilter(failing, "token", "old_filter", rule)).rejects.toThrow(
    "Created filter new_filter, but deleting the old filter old_filter failed",
  );

  const missing = (async (_token: string, method: string) => {
    calls.push("missing " + method);
    throw new Error("HTTP 404");
  }) as Parameters<typeof replaceFilter>[0];
  expect(replaceFilter(missing, "token", "gone", rule)).rejects.toThrow("HTTP 404");
});

test("replace_gmail_filter runs through the generated server and dispatch", async () => {
  const flow = setup();
  const { callback, client_id, verifier } = await authorize(flow);
  const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
  const { json } = await tokens(flow.send, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id,
    code_verifier: verifier,
    resource: origin + "/mcp",
  });
  const rule = { criteria: { from: "a@example.com" }, action: { addLabelIds: ["STARRED"] } };
  const response = await flow.send(
    "/mcp",
    mcp(json.access_token, "tools/call", {
      name: "replace_gmail_filter",
      arguments: { userId: "me", id: "old_filter", requestBody: rule },
    }),
  );
  const text = await response.text();
  expect(text).toContain("new_filter");
  expect(text).not.toContain('"isError":true');
  const gmailCalls = flow.seen
    .filter((s) => s.url.startsWith(filtersUrl))
    .map((s) => `${s.method ?? "GET"} ${s.url.slice(filtersUrl.length)}`);
  expect(gmailCalls).toEqual(["GET /old_filter", "POST ", "GET /new_filter", "DELETE /old_filter"]);
});

async function accessToken(flow: ReturnType<typeof setup>) {
  const { callback, client_id, verifier } = await authorize(flow);
  const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
  const { json } = await tokens(flow.send, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id,
    code_verifier: verifier,
    resource: origin + "/mcp",
  });
  return json.access_token;
}

test("Apps Script tools reach only the Script API and Apps Script metadata in Drive", async () => {
  const flow = setup();
  const token = await accessToken(flow);
  const call = async (name: string, args: object) => {
    const text = await (
      await flow.send("/mcp", mcp(token, "tools/call", { name, arguments: args }))
    ).text();
    expect(text).not.toContain('"isError":true');
    return flow.seen.at(-1)!;
  };
  const pinned = {
    q: "mimeType='application/vnd.google-apps.script' and trashed=false",
    fields: "files(id,name,modifiedTime),nextPageToken",
    orderBy: "modifiedTime desc",
  };
  const listed = await call("list_apps_script_projects", pinned);
  const list = new URL(listed.url);
  expect(list.origin + list.pathname).toBe("https://www.googleapis.com/drive/v3/files");
  expect(list.searchParams.get("q")).toBe(
    "mimeType='application/vnd.google-apps.script' and trashed=false",
  );
  expect(list.searchParams.get("fields")).not.toContain("content");
  expect(listed.auth).toBe("Bearer google-access-1");

  const files = [
    { name: "appsscript", type: "JSON", source: "{}" },
    { name: "Code", type: "SERVER_JS", source: "function rule() {}" },
  ];
  const updated = await call("update_apps_script_content", {
    scriptId: "abc_123",
    requestBody: { files },
  });
  expect(updated.method).toBe("PUT");
  expect(updated.url).toBe("https://script.googleapis.com/v1/projects/abc_123/content");
  expect(JSON.parse(updated.body!).files).toEqual(files);

  const executions = await call("list_apps_script_executions", {
    scriptId: "abc_123",
    pageSize: 5,
  });
  expect(executions.url).toBe(
    "https://script.googleapis.com/v1/processes:listScriptProcesses?scriptId=abc_123&pageSize=5",
  );
});

test("Apps Script arguments are validated before any call", async () => {
  const flow = setup();
  const token = await accessToken(flow);
  const before = flow.seen.length;
  for (const [name, args] of [
    ["update_apps_script_content", { scriptId: "../x", requestBody: { files: [] } }],
    ["get_apps_script_content", { scriptId: "a/b" }],
    ["list_apps_script_projects", { q: "trashed=false", fields: "files(id)", orderBy: "name" }],
    ["list_gmail_filters", { userId: "someone@example.com" }],
    [
      "create_gmail_filter",
      {
        userId: "me",
        requestBody: { criteria: { from: "a@example.com" }, action: { forward: "x@example.com" } },
      },
    ],
  ] as const) {
    const text = await (
      await flow.send("/mcp", mcp(token, "tools/call", { name, arguments: args }))
    ).text();
    expect(text).toContain('"isError":true');
  }
  expect(flow.seen.length).toBe(before);
});

test("dispatch refuses Google API calls outside its allowlist", async () => {
  const { dispatch } = await import("./api");
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    seen.push(String(url));
    return new Response("{}");
  }) as typeof fetch;
  const refused = [
    ["GET", "https://gmail.googleapis.com/gmail/v1/users/me/messages"],
    ["DELETE", "https://script.googleapis.com/v1/projects/abc"],
    ["GET", "https://script.googleapis.com/v1/projects/abc/content?versionNumber=1"],
    ["GET", "https://www.googleapis.com/drive/v3/files/abc"],
    // Running scripts and deployments are not part of the connector.
    ["POST", "https://script.googleapis.com/v1/scripts/abc:run"],
    ["POST", "https://script.googleapis.com/v1/projects/abc/deployments"],
    ["POST", "https://script.googleapis.com/v1/projects/abc/versions"],
  ];
  for (const [method, url] of refused) {
    const response = await dispatch({}, new URL(url), { method });
    expect(response.status).toBe(400);
  }
  expect(seen).toEqual([]);
});
