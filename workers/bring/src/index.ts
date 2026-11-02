import { createMcpHandler } from "agents/mcp/server";
import { createBringServer } from "../vendor/bring-mcp-catalog/src/server.js";
import { BringClient } from "../vendor/bring-mcp-catalog/src/bringClient.js";

type Env = {
  MCP_UPSTREAM_TOKEN: string;
  MCP_CREDENTIALS: string;
};

const responseHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

async function isAuthorized(presented: string | null, secret: string): Promise<boolean> {
  if (!presented?.startsWith("Bearer ") || !secret || secret.length < 32) return false;
  const token = presented.slice(7);
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404, headers: responseHeaders });
    }
    if (!(await isAuthorized(request.headers.get("Authorization"), env.MCP_UPSTREAM_TOKEN))) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { ...responseHeaders, "Content-Type": "application/json" },
      });
    }
    let creds: unknown;
    try {
      creds = JSON.parse(env.MCP_CREDENTIALS);
    } catch {
      return new Response("Credential configuration unavailable", {
        status: 503,
        headers: responseHeaders,
      });
    }
    const bring = (creds as { bring?: { username?: string; email?: string; password?: string } })
      .bring;
    const email = bring?.username || bring?.email;
    if (!email || !bring?.password) {
      return new Response("Credential configuration unavailable", {
        status: 503,
        headers: responseHeaders,
      });
    }
    // ESM source and Cloudflare Agents SDK share the same MCP SDK instance.
    const handler = createMcpHandler(() =>
      createBringServer(new BringClient(email, bring.password), "0.3.0"),
    );
    return handler(request, env);
  },
};
