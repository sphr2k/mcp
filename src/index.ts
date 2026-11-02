import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerListTools } from "bring-mcp/build/src/tools/listTools.js";
import { registerItemTools } from "bring-mcp/build/src/tools/itemTools.js";
import { registerUserTools } from "bring-mcp/build/src/tools/userTools.js";
import { registerCatalogTools } from "bring-mcp/build/src/tools/catalogTools.js";
import { SERVER_INSTRUCTIONS } from "bring-mcp/build/src/server.js";
import { BringClient } from "bring-mcp/build/src/bringClient.js";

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
      return new Response("Credential configuration unavailable", { status: 503, headers: responseHeaders });
    }
    const bring = (creds as { bring?: { username?: string; email?: string; password?: string } }).bring;
    const email = bring?.username || bring?.email;
    if (!email || !bring?.password) {
      return new Response("Credential configuration unavailable", { status: 503, headers: responseHeaders });
    }
    const handler = createMcpHandler(() => {
      // Use the SDK's ESM McpServer instance so the modern
      // 2026-07-28 server/discover protocol works in Cloudflare Workers.
      // bring-mcp ships its factory as CommonJS and registers only legacy versions.
      const server = new McpServer(
        { name: "bring-mcp", title: "Bring! Shopping Lists", version: "1.1.10",
          description: "Read and update Bring! shopping lists through the unofficial Bring! API." },
        { instructions: SERVER_INSTRUCTIONS },
      );
      const client = new BringClient(email, bring.password);
      registerListTools(server, client);
      registerItemTools(server, client);
      registerUserTools(server, client);
      registerCatalogTools(server, client);
      return server;
    });
    return handler(request, env);
  },
};
