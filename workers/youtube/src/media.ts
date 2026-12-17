// Media Worker: serves only signed /stream URLs. It has no Access ingress, so media
// players can fetch without a service token; the HMAC signature is the only check.
// The MCP Worker (index.ts) signs these URLs; see docs/adr/006-media-delivery-worker.md.
import { streamAudio } from "./innertube";
import { type StreamEnv, verifyStream } from "./stream-signing";
import { egressFetch, type EgressEnv } from "./egress";

const jsonHeaders = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const reply = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: jsonHeaders });

export default {
  async fetch(request: Request, env: StreamEnv & EgressEnv): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const match = pathname.match(/^\/stream\/([\w-]{11})$/);
    if (!match) return reply(404, "not_found");
    if (request.method !== "GET" && request.method !== "HEAD") {
      return reply(405, "method_not_allowed");
    }
    const videoId = match[1];
    if (
      !(await verifyStream(
        env,
        videoId,
        searchParams.get("exp") ?? "",
        searchParams.get("sig") ?? "",
      ))
    ) {
      return reply(401, "invalid_stream_url");
    }
    try {
      return await streamAudio(
        videoId,
        {
          rangeHeader: request.headers.get("range"),
          headOnly: request.method === "HEAD",
        },
        egressFetch(env),
      );
    } catch {
      return reply(502, "stream_failed");
    }
  },
};
