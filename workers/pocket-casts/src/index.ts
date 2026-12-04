import { indexRequest, transcriptIndexBinding } from "./transcript-index";
import { syncFolderPlaylists, transcriptScope, weeklyHistory } from "./api";
import { historyBinding, historyExportBinding } from "./history";
import worker from "./generated/index";

/** Access supplies an authenticated runtime context after Service Auth.
 * The generated OpenAPI transport expects an inbound Bearer, so adapt its
 * verification using a fresh request-scoped ephemeral value. Never accept
 * caller-supplied Authorization or persistent gateway bearer secrets.
 */
type AccessContext = { access?: unknown; exports?: { TranscriptIndex?: DurableObjectNamespace } };
type Env = {
  POCKETS_CAST_CREDENTIALS?: string;
  POCKET_CASTS_EXPORT_SIGNER?: string;
  HISTORY?: R2Bucket;
  HISTORY_EXPORTS?: R2Bucket;
};
export default {
  async fetch(request: Request, env: Env, ctx: AccessContext) {
    if (!ctx.access) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    const index = ctx.exports?.TranscriptIndex;
    const path = new URL(request.url).pathname;
    if (
      request.method === "POST" &&
      ["/mcp/transcript-import", "/mcp/transcript-import/scope"].includes(path)
    ) {
      if (!index) return new Response(null, { status: 503 });
      if (Number(request.headers.get("content-length")) > 4_000_000)
        return new Response(null, { status: 413 });
      try {
        const scope = path.endsWith("/scope");
        return await indexRequest(
          index,
          scope ? "/scope" : "/import",
          scope ? await transcriptScope(env.POCKETS_CAST_CREDENTIALS) : await request.json(),
        );
      } catch {
        return Response.json({ error: "Transcript import failed." }, { status: 502 });
      }
    }
    const ephemeral = crypto.randomUUID() + crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set("Authorization", "Bearer " + ephemeral);
    const response = await worker.fetch(new Request(request, { headers }), {
      POCKETS_CAST_CREDENTIALS: env.POCKETS_CAST_CREDENTIALS,
      [historyBinding]: env.HISTORY,
      [transcriptIndexBinding]: index,
      POCKET_CASTS_EXPORT_SIGNER: env.POCKET_CASTS_EXPORT_SIGNER,
      [historyExportBinding]: env.HISTORY_EXPORTS,
      MCP_AUTH_TOKEN: ephemeral,
      MCP_AUTH_TOKENS: undefined,
      MCP_PLAYGROUND: "off",
    });
    const result = new Response(response.body, response);
    result.headers.set("Cache-Control", "no-store");
    return result;
  },
  async scheduled(controller: ScheduledController, env: Env, ctx?: AccessContext) {
    const index = ctx?.exports?.TranscriptIndex;
    await Promise.all([
      weeklyHistory(
        { POCKETS_CAST_CREDENTIALS: env.POCKETS_CAST_CREDENTIALS, [historyBinding]: env.HISTORY },
        controller.scheduledTime,
      ),
      syncFolderPlaylists(env.POCKETS_CAST_CREDENTIALS),
      index &&
        transcriptScope(env.POCKETS_CAST_CREDENTIALS).then(async (shows) => {
          const result = await indexRequest(index, "/sync", shows);
          if (!result.ok) throw new Error("Could not schedule transcript sync.");
        }),
    ]);
  },
};
