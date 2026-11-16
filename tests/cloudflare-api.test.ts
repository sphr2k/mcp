import { expect, test } from "bun:test";
import CloudflareSDK from "cloudflare";
import { CloudflareApi } from "../src/cli/cloudflare-api";
import { CloudflareBuild } from "../src/cli/cloudflare-build";

const accountId = "a".repeat(32);
const envelope = (result: unknown, result_info = { page: 1, per_page: 100, total_pages: 1 }) =>
  Response.json({ success: true, errors: [], messages: [], result, result_info });

test("SDK client loads Portal, Access policy, Worker active revision, and MCP capabilities", async () => {
  const requests: string[] = [];
  const cf = new CloudflareSDK({
    apiToken: "fake",
    maxRetries: 0,
    fetch: async (url, options) => {
      const location = new URL(String(url));
      if (Number(location.searchParams.get("page") || "1") > 1) return envelope([]);
      requests.push(`${options?.method ?? "GET"} ${location.pathname}`);
      if (location.pathname.endsWith("/mcp/portals/mcp"))
        return envelope({
          id: "mcp",
          name: "MCP",
          hostname: "mcp.example.com",
          servers: [
            {
              server_id: "bring",
              on_behalf: false,
              updated_tools: [{ name: "ping", enabled: false }],
            },
          ],
        });
      if (location.pathname.endsWith("/mcp/servers/bring/sync"))
        return envelope({ status: "ready" });
      if (location.pathname.endsWith("/mcp/servers/bring"))
        return envelope({
          id: "bring",
          name: "Bring",
          hostname: "https://example.com/mcp",
          auth_type: "bearer",
          status: "ready",
          tools: [{ name: "ping" }],
        });
      if (location.pathname.endsWith("/mcp/servers"))
        return envelope([
          {
            id: "bring",
            name: "Bring",
            hostname: "https://example.com/mcp",
            auth_type: "bearer",
            status: "ready",
          },
        ]);
      if (location.pathname.endsWith("/access/apps"))
        return envelope([
          {
            id: "app",
            type: "self_hosted",
            destinations: [{ type: "worker", worker_id: "id-1" }],
            policies: [
              {
                id: "pol",
                decision: "non_identity",
                include: [{ service_token: { token_id: "tok" } }],
              },
            ],
          },
        ]);
      if (location.pathname.endsWith("/workers/scripts-search"))
        return envelope([{ id: "id-1", script_name: "mcp-bring" }]);
      if (location.pathname.endsWith("/workers/scripts/mcp-bring/deployments"))
        return envelope({
          deployments: [{ versions: [{ version_id: "version-1", percentage: 100 }] }],
        });
      if (location.pathname.endsWith("/workers/scripts/mcp-bring/versions/version-1"))
        return envelope({
          resources: {
            bindings: [
              { name: "MCP_DEPLOY_FINGERPRINT", type: "plain_text", text: "a".repeat(64) },
            ],
          },
        });
      throw new Error(`Unexpected mock endpoint ${location.pathname}`);
    },
  });
  const api = new CloudflareApi(accountId, cf, new CloudflareBuild("/tmp"));
  expect((await api.portal("mcp"))?.servers?.[0].updated_tools).toEqual([
    { name: "ping", enabled: false },
  ]);
  expect((await api.servers())[0]?.id).toBe("bring");
  expect(
    (await api.accessApplications())[0]?.policies?.[0]?.include?.[0]?.service_token?.token_id,
  ).toBe("tok");
  expect((await api.worker("mcp-bring"))?.fingerprint).toBe("a".repeat(64));
  expect((await api.syncServer("bring")).tools).toEqual([{ name: "ping" }]);
  expect(requests.some((x) => x.includes("/versions/version-1"))).toBe(true);
});

test("externally managed Worker lookup does not inspect or alter deployment versions", async () => {
  const requests: string[] = [];
  const cf = new CloudflareSDK({
    apiToken: "fake",
    maxRetries: 0,
    fetch: async (url) => {
      const pathname = new URL(String(url)).pathname;
      requests.push(pathname);
      if (pathname.endsWith("/scripts-search"))
        return envelope([{ script_name: "flareding-staging", id: "existing-worker-123" }]);
      throw new Error("Unexpected Worker deployment request: " + pathname);
    },
  });
  const api = new CloudflareApi(accountId, cf, new CloudflareBuild("/tmp"));
  expect(await api.existingWorker("flareding-staging")).toEqual({
    name: "flareding-staging",
    id: "existing-worker-123",
  });
  expect(await api.existingWorker("unknown-worker")).toBeUndefined();
  expect(requests.every((path) => path.endsWith("/scripts-search"))).toBe(true);
});

test("SDK worker read fails closed when active deployment has two versions", async () => {
  const cf = new CloudflareSDK({
    apiToken: "fake",
    maxRetries: 0,
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/scripts-search"))
        return envelope([{ script_name: "mcp-bring", id: "x" }]);
      return envelope({
        deployments: [
          {
            versions: [
              { version_id: "one", percentage: 80 },
              { version_id: "two", percentage: 20 },
            ],
          },
        ],
      });
    },
  });
  const api = new CloudflareApi(accountId, cf, new CloudflareBuild("/tmp"));
  await expect(api.worker("mcp-bring")).rejects.toThrow("Multiple active Worker versions");
});

test("SDK distinguishes missing Portal from non-404 Cloudflare API errors", async () => {
  const missing = new CloudflareSDK({
    apiToken: "fake",
    maxRetries: 0,
    fetch: async () =>
      Response.json(
        {
          success: false,
          errors: [{ code: 1000, message: "missing" }],
          messages: [],
          result: null,
        },
        { status: 404 },
      ),
  });
  expect(
    await new CloudflareApi(accountId, missing, new CloudflareBuild("/tmp")).portal("none"),
  ).toBeUndefined();
  const unavailable = new CloudflareSDK({
    apiToken: "fake",
    maxRetries: 0,
    fetch: async () =>
      Response.json(
        {
          success: false,
          errors: [{ code: 1000, message: "unavailable" }],
          messages: [],
          result: null,
        },
        { status: 503 },
      ),
  });
  await expect(
    new CloudflareApi(accountId, unavailable, new CloudflareBuild("/tmp")).portal("none"),
  ).rejects.toThrow();
});

test("secret API sends protected body and errors cannot echo secret", async () => {
  const secret = "MY-VERY-SENSITIVE-FAKE-TOKEN";
  const cf = new CloudflareSDK({
    apiToken: "fake",
    maxRetries: 0,
    fetch: async (_url, options) => {
      const body = String(options?.body);
      expect(body).toContain(secret);
      return Response.json(
        {
          success: false,
          errors: [{ code: 123, message: "secret was " + secret }],
          messages: [],
          result: null,
        },
        { status: 400 },
      );
    },
  });
  const api = new CloudflareApi(accountId, cf, new CloudflareBuild("/tmp"));
  await expect(api.putWorkerSecret("mcp-bring", "API_KEY", secret)).rejects.toThrow(
    "secret update failed",
  );
  try {
    await api.putWorkerSecret("mcp-bring", "API_KEY", secret);
  } catch (e) {
    expect(String(e)).not.toContain(secret);
  }
});

test("SDK mutates portals, servers and Access applications through typed endpoints", async () => {
  const requests: string[] = [];
  const cf = new CloudflareSDK({
    apiToken: "test",
    maxRetries: 0,
    fetch: async (url, options) => {
      requests.push(`${options?.method} ${new URL(String(url)).pathname}`);
      return envelope({});
    },
  });
  const api = new CloudflareApi(accountId, cf, new CloudflareBuild("/tmp"));
  await api.createPortal({ id: "mcp", hostname: "mcp.example.com", name: "MCP", servers: [] });
  await api.updatePortal("mcp", { name: "MCP", servers: [{ server_id: "bring" }] });
  await api.createServer({
    id: "bring",
    name: "Bring",
    hostname: "https://example.com/mcp",
    auth_type: "bearer",
  });
  await api.updateServer("bring", { name: "Bring" });
  await api.createServerAccess(
    { id: "bring", name: "Bring", hostname: "https://example.com/mcp", auth_type: "bearer" },
    "policy-id",
  );
  await api.deleteServer("bring");
  expect(requests.map((x) => x.split(" ")[0])).toEqual([
    "POST",
    "PUT",
    "POST",
    "PUT",
    "POST",
    "DELETE",
  ]);
  expect(requests[4]).toContain("/access/apps");
});

test("SDK server mutation errors redact returned credentials", async () => {
  const marker = "fake-sensitive-value-for-test";
  const cf = new CloudflareSDK({
    apiToken: "test",
    maxRetries: 0,
    fetch: async () =>
      Response.json(
        { success: false, errors: [{ code: 123, message: marker }], result: null },
        { status: 400 },
      ),
  });
  const api = new CloudflareApi(accountId, cf, new CloudflareBuild("/tmp"));
  try {
    await api.updateServer("bring", { auth_credentials: marker });
  } catch (error) {
    expect(String(error)).toContain("MCP server update failed");
    expect(String(error)).not.toContain(marker);
  }
});

test("SDK paginates MCP server discovery past the first page", async () => {
  const cf = new CloudflareSDK({
    apiToken: "test",
    maxRetries: 0,
    fetch: async (url) => {
      const page = Number(new URL(String(url)).searchParams.get("page") || "1");
      const n = page === 1 ? 100 : page === 2 ? 1 : 0;
      const data = Array.from({ length: n }, (_, i) => ({
        id: `page-${page}-${i}`,
        name: "x",
        hostname: "https://example.com/mcp",
        auth_type: "unauthenticated",
      }));
      return envelope(data, { page, per_page: 100, total_pages: 2 });
    },
  });
  const api = new CloudflareApi(accountId, cf, new CloudflareBuild("/tmp"));
  expect((await api.servers()).at(-1)?.id).toBe("page-2-0");
  expect(await api.servers()).toHaveLength(101);
});
