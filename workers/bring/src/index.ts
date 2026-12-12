import { createMcpHandler } from "agents/mcp/server";
import { createBringServer } from "../vendor/bring-mcp-catalog/src/server.js";
import { BringClient } from "../vendor/bring-mcp-catalog/src/bringClient.js";

type Env = {
  BRING_CREDENTIALS: string;
};

const responseHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export default {
  async fetch(request: Request, env: Env, ctx: { access?: unknown }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: { ...responseHeaders, "Content-Type": "application/json" },
      });
    }
    // Cloudflare Access Service Auth runs before the Worker; the runtime
    // context is authoritative. Caller-controlled headers are not identities.
    if (!ctx.access) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { ...responseHeaders, "Content-Type": "application/json" },
      });
    }
    let creds: unknown;
    try {
      creds = JSON.parse(env.BRING_CREDENTIALS);
    } catch {
      return new Response("Credential configuration unavailable", {
        status: 503,
        headers: responseHeaders,
      });
    }
    const bring = creds as { username?: string; email?: string; password?: string } | null;
    const email = bring?.username || bring?.email;
    if (
      typeof email !== "string" ||
      !email ||
      typeof bring?.password !== "string" ||
      !bring.password
    ) {
      return new Response("Credential configuration unavailable", {
        status: 503,
        headers: responseHeaders,
      });
    }
    // ESM source and Cloudflare Agents SDK share the same MCP SDK instance.
    const handler = createMcpHandler(() =>
      createBringServer(new BringClient(email, bring.password), "0.3.0"),
    );
    return handler(request, env, ctx as never);
  },
};
