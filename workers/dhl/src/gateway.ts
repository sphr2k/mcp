import { serveGenerated } from "./generated/adapter";

/** Access supplies an authenticated runtime context after Service Auth; the
 * generated server only ever sees a request-scoped ephemeral bearer.
 */
type AccessContext = { access?: unknown };
const headers = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const reply = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers });

export default {
  fetch(request: Request, env: Record<string, string>, ctx: AccessContext) {
    if (!ctx.access) return reply(401, "unauthorized");
    if (new URL(request.url).pathname !== "/mcp") return reply(404, "not_found");
    return serveGenerated(request, env);
  },
};
