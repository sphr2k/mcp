import type { Env } from "./env";
import { isSafeUpstreamUrl } from "./signing";

const MAX_REDIRECTS = 5;

/**
 * Send one request through the home egress proxy (sphr2k/homelab, 50-egress-proxy) and return
 * redirects. A Worker cannot use CONNECT, so it names the target host in a header. The EGRESS
 * binding presents the client certificate. Without binding and host, as in `cf dev`, the request
 * goes out directly. With only one of them it fails.
 */
export async function egressRequest(
  { EGRESS, YTDLP_EGRESS_HOST }: Env,
  target: URL,
  init: RequestInit,
): Promise<Response> {
  if (!isSafeUpstreamUrl(target.href)) throw new Error("unsafe_upstream_url");
  // Cloudflare's cache would drop Range and mix up targets, because its key has no X-Egress-Host.
  const request = { ...init, redirect: "manual", cache: "no-store" } as const;
  if (!EGRESS && !YTDLP_EGRESS_HOST) return fetch(target, request);
  if (!EGRESS || !YTDLP_EGRESS_HOST) throw new Error("egress_misconfigured");
  const headers = new Headers(init.headers);
  headers.set("X-Egress-Host", target.host);
  return EGRESS.fetch(`https://${YTDLP_EGRESS_HOST}${target.pathname}${target.search}`, {
    ...request,
    headers,
  });
}

/**
 * `fetch` through the egress proxy. Lookup and media have to use the same address, because YouTube
 * refuses its media URLs to any other.
 */
export function egressFetch(env: Env): typeof fetch {
  return (async (input: string | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    let target = new URL(input);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await egressRequest(env, target, { ...init, headers });
      const location = response.headers.get("Location");
      if (response.status < 300 || response.status > 399 || !location) {
        // Callers resolve relative addresses against the final URL.
        return Object.defineProperty(response, "url", { value: target.href });
      }
      await response.body?.cancel();
      if (init.redirect === "error" || init.body) throw new Error("unexpected_redirect");
      const next = new URL(location, target);
      if (next.host !== target.host) headers.delete("Cookie");
      target = next;
    }
    throw new Error("too_many_redirects");
  }) as typeof fetch;
}
