// Routes YouTube and googlevideo requests through the homelab egress HTTP endpoint.
// Off unless YOUTUBE_EGRESS_ENABLED is "1". Only the allowlisted hosts are routed;
// every other host is refused, so this cannot be used as a general relay.
import type { FetchFn } from "./innertube";

export interface EgressEnv {
  YOUTUBE_EGRESS_ENABLED?: string;
  /** Base of the egress HTTP endpoint, e.g. https://egress-http.homelab.janwerner.de */
  YOUTUBE_EGRESS_HTTP_BASE?: string;
  /** Bearer token for the egress endpoint (Doppler EGRESS_PROXY_TOKENS["youtube-mcp"]). */
  YOUTUBE_EGRESS_TOKEN?: string;
}

const ALLOWED_HOST = /^(www\.|m\.)?youtube\.com$|^([a-z0-9-]+\.)*googlevideo\.com$/;
const MAX_REDIRECTS = 5;

export function isEgressEnabled(env: EgressEnv): boolean {
  return env.YOUTUBE_EGRESS_ENABLED === "1";
}

function hostOf(input: string | URL | Request): URL {
  return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
}

// Returns a fetch-compatible function. With egress disabled it is plain fetch.
export function egressFetch(env: EgressEnv, upstream: FetchFn = fetch): FetchFn {
  if (!isEgressEnabled(env)) return upstream;
  const base = env.YOUTUBE_EGRESS_HTTP_BASE;
  const token = env.YOUTUBE_EGRESS_TOKEN;
  if (!base || !token) throw new Error("egress enabled but YOUTUBE_EGRESS_HTTP_BASE or YOUTUBE_EGRESS_TOKEN is missing");
  const egressBase = new URL(base);

  return async (input, init) => {
    let target = hostOf(input);
    let method = (init?.method ?? "GET").toUpperCase();
    let body = init?.body;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!ALLOWED_HOST.test(target.hostname)) {
        throw new Error(`host not allowed through egress: ${target.hostname}`);
      }
      const headers = new Headers(init?.headers);
      headers.delete("host");
      headers.set("authorization", `Bearer ${token}`);
      headers.set("x-egress-host", target.hostname);

      const url = new URL(target.pathname + target.search, egressBase);
      const res = await upstream(url, { method, headers, body, redirect: "manual" });
      if (res.status !== 301 && res.status !== 302 && res.status !== 303 && res.status !== 307 && res.status !== 308) {
        return res;
      }
      const location = res.headers.get("location");
      if (!location) return res;
      // Follow the redirect ourselves so X-Egress-Host always names the host we ask for.
      target = new URL(location, target);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
    }
    throw new Error("too many redirects through egress");
  };
}
