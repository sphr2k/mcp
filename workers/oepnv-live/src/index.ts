import { ImtaktProxy, defaultImtakt } from "./proxy";
import { defaultUpstream } from "./netnou";
type Env = { OEPNV_UPSTREAM?: string; IMTAKT_UPSTREAM?: string };
const proxies = new Map<string, ImtaktProxy>();
const reply = (status: number, error: string) =>
  Response.json(
    { error },
    { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
export default {
  async fetch(request: Request, env: Env, ctx: { access?: unknown }) {
    if (new URL(request.url).pathname !== "/mcp") return reply(404, "not_found");
    if (!ctx.access) return reply(401, "unauthorized");
    if (!["GET", "POST", "DELETE"].includes(request.method))
      return reply(405, "method_not_allowed");
    const imtakt = env.IMTAKT_UPSTREAM ?? defaultImtakt,
      netnou = env.OEPNV_UPSTREAM ?? defaultUpstream;
    const key = JSON.stringify([imtakt, netnou]);
    let proxy = proxies.get(key);
    if (!proxy) {
      proxy = new ImtaktProxy(imtakt, netnou);
      proxies.set(key, proxy);
    }
    return proxy.handle(request);
  },
};
