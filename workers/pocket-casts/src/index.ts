import { indexRequest, transcriptIndexBinding } from "./transcript-index";
import { syncFolderPlaylists, transcriptScope, weeklyHistory } from "./api";
import { historyBinding, historyExportBinding } from "./history";
import { serveGenerated } from "./generated/adapter";

/** Access supplies an authenticated runtime context after Service Auth; the
 * generated server only ever sees a request-scoped ephemeral bearer.
 */
const jsonHeaders = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const reply = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: jsonHeaders });
type AccessContext = { access?: unknown; exports?: { TranscriptIndex?: DurableObjectNamespace } };
type Env = {
  POCKET_CASTS_CREDENTIALS?: string;
  POCKET_CASTS_EXPORT_SIGNER?: string;
  HISTORY_EXPORT_BUCKET_NAME?: string;
  HISTORY?: R2Bucket;
  HISTORY_EXPORTS?: R2Bucket;
};
export default {
  async fetch(request: Request, env: Env, ctx: AccessContext) {
    if (!ctx.access) return reply(401, "unauthorized");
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
          scope ? await transcriptScope(env.POCKET_CASTS_CREDENTIALS) : await request.json(),
        );
      } catch {
        return Response.json({ error: "Transcript import failed." }, { status: 502 });
      }
    }
    if (path !== "/mcp") return reply(404, "not_found");
    return serveGenerated(
      request,
      {},
      {
        POCKET_CASTS_CREDENTIALS: env.POCKET_CASTS_CREDENTIALS,
        [historyBinding]: env.HISTORY,
        [transcriptIndexBinding]: index,
        POCKET_CASTS_EXPORT_SIGNER: env.POCKET_CASTS_EXPORT_SIGNER,
        HISTORY_EXPORT_BUCKET_NAME: env.HISTORY_EXPORT_BUCKET_NAME,
        [historyExportBinding]: env.HISTORY_EXPORTS,
      },
    );
  },
  async scheduled(controller: ScheduledController, env: Env, ctx?: AccessContext) {
    const index = ctx?.exports?.TranscriptIndex;
    await Promise.all([
      weeklyHistory(
        { POCKET_CASTS_CREDENTIALS: env.POCKET_CASTS_CREDENTIALS, [historyBinding]: env.HISTORY },
        controller.scheduledTime,
      ),
      syncFolderPlaylists(env.POCKET_CASTS_CREDENTIALS),
      index &&
        transcriptScope(env.POCKET_CASTS_CREDENTIALS).then(async (shows) => {
          const result = await indexRequest(index, "/sync", shows);
          if (!result.ok) throw new Error("Could not schedule transcript sync.");
        }),
    ]);
  },
};
