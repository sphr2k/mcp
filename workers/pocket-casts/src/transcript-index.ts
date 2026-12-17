import {
  downloadTranscript,
  episodeLinks,
  transcriptCatalog,
  type Podcast,
  type TranscriptDocument,
} from "./transcript-documents";

export const transcriptIndexBinding = Symbol("Pocket Casts transcript index");
const internalOrigin = "https://transcript-index.invalid";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function indexRequest(index: DurableObjectNamespace, path: string, value?: unknown) {
  const stub = index.get(index.idFromName("library"));
  return stub.fetch(
    internalOrigin + path,
    value === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(value),
        },
  );
}

function editDistance(a: string, b: string) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  let beforePrevious = previous;
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + Number(a[i - 1] !== b[j - 1]),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        current[j] = Math.min(current[j], beforePrevious[j - 2] + 1);
    }
    beforePrevious = previous;
    previous = current;
  }
  return previous[b.length];
}

// Rows read are metered, so the queue is read through an index on `published`
// and /status reads stored totals instead of counting the tables.
export const nextPendingEpisodes =
  "SELECT episode,payload,attempts FROM pending_episodes ORDER BY published DESC LIMIT 3";
export const statusQuery = `WITH RECURSIVE shows(podcast) AS (
    SELECT min(podcast) FROM episodes
    UNION ALL SELECT (SELECT min(podcast) FROM episodes WHERE podcast > shows.podcast) FROM shows
    WHERE shows.podcast IS NOT NULL)
  SELECT (SELECT value FROM totals WHERE name='episodes') AS indexedEpisodes,
    (SELECT count(podcast) FROM shows) AS indexedPodcasts,
    (SELECT value FROM totals WHERE name='passages') AS indexedPassages,
    (SELECT count(*) FROM scope) AS scopedPodcasts,
    (SELECT count(*) FROM pending_shows) AS pendingPodcasts,
    (SELECT count(*) FROM pending_episodes) AS pendingEpisodes`;

export class TranscriptIndex {
  private readonly sql: SqlStorage;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: { TRANSCRIPTS: R2Bucket },
  ) {
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY, episode TEXT NOT NULL UNIQUE, podcast TEXT NOT NULL, podcast_title TEXT NOT NULL,
        title TEXT NOT NULL, published TEXT NOT NULL, object_key TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS episodes_podcast ON episodes(podcast);
      CREATE TABLE IF NOT EXISTS passages (
        id INTEGER PRIMARY KEY, episode_id INTEGER NOT NULL, start REAL, end REAL
      );
      CREATE INDEX IF NOT EXISTS passages_episode ON passages(episode_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(title, body);
      CREATE VIRTUAL TABLE IF NOT EXISTS vocabulary USING fts5vocab(fts, row);
      CREATE TABLE IF NOT EXISTS scope (podcast TEXT PRIMARY KEY, title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_shows (podcast TEXT PRIMARY KEY, title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_episodes (
        episode TEXT PRIMARY KEY, published TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS pending_episodes_published ON pending_episodes(published);
      CREATE TABLE IF NOT EXISTS totals (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
    `);
  }

  private add(name: "episodes" | "passages", change: number) {
    this.sql.exec("UPDATE totals SET value=value+? WHERE name=?", change, name);
  }

  private candidates(term: string) {
    if (term.length < 6) return [];
    const size = term.length >= 9 ? 2 : 1;
    const prefix = term.slice(0, 2);
    return this.sql
      .exec<{ term: string; doc: number }>(
        "SELECT term, doc FROM vocabulary WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ? LIMIT 4000",
        prefix,
        prefix + "\uffff",
        term.length - size,
        term.length + size,
      )
      .toArray()
      .filter((entry) => !entry.term.startsWith(term))
      .map((entry) => ({ ...entry, distance: editDistance(term, entry.term) }))
      .filter(({ distance }) => distance <= size)
      .sort((a, b) => a.distance - b.distance || b.doc - a.doc)
      .slice(0, 5)
      .map(({ term }) => term);
  }

  private search(url: URL) {
    const q = url.searchParams.get("q")?.trim() ?? "";
    const terms =
      q
        .toLowerCase()
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .match(/[\p{L}\p{N}]+/gu) ?? [];
    const limit = Number(url.searchParams.get("limit") ?? 12);
    const podcast = url.searchParams.get("podcastUuid");
    if (
      q.length > 120 ||
      !terms.length ||
      terms.length > 8 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (podcast && !uuid.test(podcast))
    )
      return Response.json(
        { error: "Provide a search query and a limit from 1 to 50." },
        { status: 400 },
      );
    const fuzzy = url.searchParams.get("fuzzy") !== "false";
    const expanded = terms.map((term) => ({
      term,
      alternatives: fuzzy ? this.candidates(term) : [],
    }));
    const match = expanded
      .map(
        ({ term, alternatives }) =>
          "(" +
          [`"${term}"*`, ...alternatives.map((value) => `"${value.replaceAll('"', '""')}"`)].join(
            " OR ",
          ) +
          ")",
      )
      .join(" AND ");
    const hits = this.sql
      .exec(
        `SELECT e.episode AS episodeUuid, e.podcast AS podcastUuid, e.podcast_title AS podcastTitle,
              e.title AS episodeTitle, e.published, p.start AS startSeconds, p.end AS endSeconds,
              snippet(fts, 1, '[', ']', ' … ', 32) AS snippet,
              'https://pca.st/episode/' || e.episode AS episodeUrl
       FROM fts JOIN passages p ON p.id=fts.rowid JOIN episodes e ON e.id=p.episode_id
       WHERE fts MATCH ? AND e.podcast IN (SELECT podcast FROM scope) AND (? IS NULL OR e.podcast=?)
       ORDER BY bm25(fts, 1.0, 4.0), e.published DESC LIMIT ?`,
        match,
        podcast,
        podcast,
        limit,
      )
      .toArray();
    return Response.json({
      query: q,
      expansions: expanded.filter(({ alternatives }) => alternatives.length),
      hits,
    });
  }

  private async importDocument(document: TranscriptDocument) {
    if (
      !uuid.test(document.episodeUuid) ||
      !uuid.test(document.podcastUuid) ||
      typeof document.original !== "string" ||
      document.original.length > 1_000_000 ||
      !Array.isArray(document.passages) ||
      !document.passages.length ||
      document.passages.length > 6000
    )
      return Response.json({ error: "Invalid transcript document." }, { status: 400 });
    if (
      !this.sql.exec("SELECT podcast FROM scope WHERE podcast=?", document.podcastUuid).toArray()
        .length
    )
      return Response.json({ error: "Podcast outside the configured folder." }, { status: 409 });
    const bytes = new TextEncoder().encode(document.original);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const key = `originals/${document.podcastUuid}/${document.episodeUuid}/${hash}`;
    const current = () =>
      this.sql
        .exec<{ id: number; object_key: string }>(
          "SELECT id, object_key FROM episodes WHERE episode=?",
          document.episodeUuid,
        )
        .toArray()[0];
    if (current()?.object_key === key) return Response.json({ status: "unchanged" });
    await this.env.TRANSCRIPTS.put(key, bytes, {
      httpMetadata: { contentType: document.mediaType },
    });
    const status = this.state.storage.transactionSync(() => {
      const previous = current();
      if (previous?.object_key === key) return "unchanged";
      if (previous) {
        this.sql.exec(
          "DELETE FROM fts WHERE rowid IN (SELECT id FROM passages WHERE episode_id=?)",
          previous.id,
        );
        const removed = this.sql.exec(
          "DELETE FROM passages WHERE episode_id=? RETURNING id",
          previous.id,
        );
        this.add("passages", -removed.toArray().length);
      } else this.add("episodes", 1);
      this.add("passages", document.passages.length);
      const { id } = this.sql
        .exec<{ id: number }>(
          `INSERT INTO episodes(episode,podcast,podcast_title,title,published,object_key) VALUES(?,?,?,?,?,?)
         ON CONFLICT(episode) DO UPDATE SET podcast=excluded.podcast, podcast_title=excluded.podcast_title,
           title=excluded.title,published=excluded.published,object_key=excluded.object_key RETURNING id`,
          document.episodeUuid,
          document.podcastUuid,
          document.podcastTitle,
          document.episodeTitle,
          document.published,
          key,
        )
        .one();
      for (const passage of document.passages) {
        const { id: row } = this.sql
          .exec<{ id: number }>(
            "INSERT INTO passages(episode_id,start,end) VALUES(?,?,?) RETURNING id",
            id,
            passage.startSeconds,
            passage.endSeconds,
          )
          .one();
        this.sql.exec(
          "INSERT INTO fts(rowid,title,body) VALUES(?,?,?)",
          row,
          passage === document.passages[0] ? document.episodeTitle : "",
          passage.text,
        );
      }
      return "indexed";
    });
    return Response.json({ status, passages: document.passages.length });
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/search" && request.method === "GET") return this.search(url);
    if (url.pathname === "/status" && request.method === "GET") {
      // An index from before the totals existed counts its tables once.
      if (this.sql.exec("SELECT count(*) AS stored FROM totals").one().stored !== 2)
        this.sql.exec(`INSERT OR REPLACE INTO totals(name,value)
          SELECT 'episodes', count(*) FROM episodes UNION ALL SELECT 'passages', count(*) FROM passages`);
      return Response.json(this.sql.exec(statusQuery).one());
    }
    if (url.pathname === "/import" && request.method === "POST")
      return this.importDocument(await request.json<TranscriptDocument>());
    if (["/scope", "/sync"].includes(url.pathname) && request.method === "POST") {
      const shows = await request.json<Podcast[]>();
      this.state.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM scope");
        for (const show of shows) {
          this.sql.exec(
            "INSERT INTO scope(podcast,title) VALUES(?,?)",
            show.uuid,
            show.title ?? "",
          );
          if (url.pathname === "/sync")
            this.sql.exec(
              "INSERT OR REPLACE INTO pending_shows(podcast,title) VALUES(?,?)",
              show.uuid,
              show.title ?? "",
            );
        }
      });
      if (url.pathname === "/sync" && (await this.state.storage.getAlarm()) === null)
        await this.state.storage.setAlarm(Date.now() + 1000);
      return Response.json({ queued: shows.length });
    }
    return new Response(null, { status: 404 });
  }

  async alarm() {
    // Set the next checkpoint before doing I/O so a failed run leaves work scheduled.
    await this.state.storage.setAlarm(Date.now() + 15000);
    type Entry = Awaited<ReturnType<typeof transcriptCatalog>>[number];
    type Job = { show: Podcast; entry: Entry };
    const pending = this.sql
      .exec<{ episode: string; payload: string; attempts: number }>(nextPendingEpisodes)
      .toArray();
    if (pending.length) {
      await Promise.all(
        pending.map(async ({ episode, payload, attempts }) => {
          const job = JSON.parse(payload) as Job;
          try {
            const document = await downloadTranscript(job.show, job.entry);
            if (!document || !(await this.importDocument(document)).ok)
              throw new Error("Missing transcript.");
            this.sql.exec("DELETE FROM pending_episodes WHERE episode=?", episode);
          } catch {
            if (attempts >= 2)
              this.sql.exec("DELETE FROM pending_episodes WHERE episode=?", episode);
            else
              this.sql.exec(
                "UPDATE pending_episodes SET attempts=attempts+1 WHERE episode=?",
                episode,
              );
          }
        }),
      );
      return;
    }
    const show = this.sql
      .exec<Podcast & Record<string, SqlStorageValue>>(
        "SELECT podcast AS uuid,title FROM pending_shows ORDER BY podcast LIMIT 1",
      )
      .toArray()[0];
    if (!show) {
      await this.state.storage.deleteAlarm();
      return;
    }
    const entries = await transcriptCatalog(show).catch(() => undefined);
    this.state.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM pending_shows WHERE podcast=?", show.uuid);
      if (!entries) return;
      const indexed = new Set(
        this.sql
          .exec<{ episode: string }>("SELECT episode FROM episodes WHERE podcast=?", show.uuid)
          .toArray()
          .map(({ episode }) => episode),
      );
      for (const entry of entries)
        if (!indexed.has(entry.uuid) && episodeLinks(entry).length)
          this.sql.exec(
            "INSERT OR IGNORE INTO pending_episodes(episode,published,payload) VALUES(?,?,?)",
            entry.uuid,
            entry.published ?? "",
            JSON.stringify({ show, entry }),
          );
    });
  }
}
