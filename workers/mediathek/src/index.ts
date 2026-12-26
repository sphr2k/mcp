import { serveGenerated } from "./generated/adapter";

const reply = (status: number, error: string) =>
  Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
  );

export default {
  fetch(request: Request, _env: object, ctx: { access?: unknown }) {
    if (!ctx.access) return reply(401, "unauthorized");
    if (new URL(request.url).pathname !== "/mcp") return reply(404, "not_found");
    return serveGenerated(request, {});
  },
};
