import { serveGenerated } from "./generated/adapter";

const headers = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
};

export default {
  fetch(request: Request, env: Record<string, string>, ctx: { access?: unknown }) {
    if (!ctx.access) return new Response('{"error":"unauthorized"}', { headers, status: 401 });
    if (new URL(request.url).pathname !== "/mcp") {
      return new Response('{"error":"not_found"}', { headers, status: 404 });
    }
    return serveGenerated(request, env);
  },
};
