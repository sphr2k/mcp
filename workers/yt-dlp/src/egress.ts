import type { Env } from "./env";
import { isSafeUpstreamUrl } from "./signing";

const MAX_REDIRECTS = 5;

/**
 * Fetch through the home egress proxy (sphr2k/homelab, 50-egress-proxy), like yt-dlp in the
 * container: YouTube refuses its media URLs to any address other than the one that asked for them.
 * A Worker cannot use CONNECT, so it names the target host in a header. The EGRESS binding presents
 * the client certificate. Without it, for example in `cf dev`, requests go out directly.
 */
export function egressFetch({ EGRESS, YTDLP_EGRESS_HOST }: Env): typeof fetch {
  if (!EGRESS || !YTDLP_EGRESS_HOST) return ((input, init) => fetch(input, init)) as typeof fetch;
  return (async (input: string | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    let target = new URL(input);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isSafeUpstreamUrl(target.href)) throw new Error("unsafe_upstream_url");
      headers.set("X-Egress-Host", target.host);
      const response = await EGRESS.fetch(
        `https://${YTDLP_EGRESS_HOST}${target.pathname}${target.search}`,
        // Cloudflare's cache would drop Range and mix up targets, because its key has no X-Egress-Host.
        { ...init, headers, redirect: "manual", cache: "no-store" },
      );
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
