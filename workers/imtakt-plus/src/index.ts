import { ImtaktProxy, defaultImtakt } from "./proxy";
import { defaultUpstream } from "./netnou";
import { defaultSwb } from "./swb";
import { accessGranted, type AccessEnv } from "./access";
import { StationIndex, type Assets } from "./stations";
// ASSETS has the station index (stations-assets.ts).
type Env = AccessEnv & { OEPNV_UPSTREAM?: string; IMTAKT_UPSTREAM?: string; ASSETS?: Assets };
const proxies = new Map<string, ImtaktProxy>();
const reply = (status: number, error: string) =>
  Response.json(
    { error },
    { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
export default {
  async fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname !== "/mcp") return reply(404, "not_found");
    if (!(await accessGranted(request, env))) return reply(401, "unauthorized");
    if (!["GET", "POST", "DELETE"].includes(request.method))
      return reply(405, "method_not_allowed");
    const imtakt = env.IMTAKT_UPSTREAM ?? defaultImtakt,
      netnou = env.OEPNV_UPSTREAM ?? defaultUpstream;
    const key = JSON.stringify([imtakt, netnou]);
    let proxy = proxies.get(key);
    if (!proxy) {
      const stations = env.ASSETS ? new StationIndex(env.ASSETS) : undefined;
      proxy = new ImtaktProxy(imtakt, netnou, undefined, undefined, defaultSwb, stations);
      proxies.set(key, proxy);
    }
    return proxy.handle(request);
  },
};
