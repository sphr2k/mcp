import { forwardToResolver } from "./container";
import { DurableObject } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { ContainerHandle, Env } from "./env";
import { createServer, readFramesViaContainer, resolveViaContainer } from "./server";

export type { Env };

export class YtDlpContainer extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const container = (this.ctx as unknown as { container?: ContainerHandle }).container;
    if (!container) {
      return new Response(JSON.stringify({ error: "container_unavailable" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    return forwardToResolver(container, request, this.env);
  }
}

const jsonHeaders = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const reply = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: jsonHeaders });

type ExecContext = Parameters<ReturnType<typeof createMcpHandler>>[2] & {
  exports?: { YtDlpContainer?: DurableObjectNamespace };
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecContext) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/mcp") return reply(404, "not_found");
    if (!ctx?.access) return reply(401, "unauthorized");
    const ns = env.YTDLP_CONTAINER ?? ctx?.exports?.YtDlpContainer;
    return createMcpHandler(() =>
      createServer(
        env,
        (url) => resolveViaContainer(ns, url),
        (request) => readFramesViaContainer(ns, request),
      ),
    )(request, env, ctx);
  },
};
