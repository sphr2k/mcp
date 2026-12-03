import worker from "./generated/index";

/** Access supplies an authenticated runtime context after Service Auth.
 * The generated OpenAPI transport expects an inbound Bearer, so adapt its
 * verification using a fresh request-scoped ephemeral value. Never accept
 * caller-supplied Authorization or persistent gateway bearer secrets.
 */
type AccessContext = { access?: unknown };
export default {
  async fetch(request: Request, env: Record<string, string>, ctx: AccessContext) {
    if (!ctx.access) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    const ephemeral = crypto.randomUUID() + crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set("Authorization", "Bearer " + ephemeral);
    const response = await worker.fetch(new Request(request, { headers }), {
      ...env,
      MCP_AUTH_TOKEN: ephemeral,
      MCP_AUTH_TOKENS: undefined,
      MCP_PLAYGROUND: "off",
    });
    const result = new Response(response.body, response);
    result.headers.set("Cache-Control", "no-store");
    return result;
  },
};
