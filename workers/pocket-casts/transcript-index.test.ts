import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { transcriptPassages } from "./src/transcript-documents";

test("the SQLite Durable Object indexes transcripts and expands misspelled medical terms", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "pocket-casts-index-"));
  const entrypoint = join(fixture, "worker.ts");
  await Bun.write(
    entrypoint,
    `
    import { TranscriptIndex as Index } from ${JSON.stringify(import.meta.dir + "/src/transcript-object.ts")};
    import { nextPendingEpisodes, statusQuery } from ${JSON.stringify(import.meta.dir + "/src/transcript-index.ts")};
    // Reports the rows the queue and status queries read, which Cloudflare meters.
    export class TranscriptIndex extends Index {
      fetch(request) {
        if (new URL(request.url).pathname !== "/rows-read") return super.fetch(request);
        const sql = this.ctx.storage.sql;
        for (let i = 0; i < 500; i++)
          sql.exec("INSERT INTO pending_episodes(episode,published,payload) VALUES(?,?,'{}')", "e" + i, "2026-01-" + i);
        const read = (query) => { const cursor = sql.exec(query); cursor.toArray(); return cursor.rowsRead; };
        const queue = read(nextPendingEpisodes);
        sql.exec("DELETE FROM pending_episodes");
        return Response.json({ queue, status: read(statusQuery) });
      }
    }
    export default { fetch(request, env, ctx) {
      const index = ctx.exports.TranscriptIndex;
      return index.get(index.idFromName("library")).fetch(request);
    }};
  `,
  );
  const bundle = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    external: ["cloudflare:workers"],
  });
  await rm(fixture, { recursive: true, force: true });
  expect(bundle.success).toBe(true);
  const source = await bundle.outputs[0].text();
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: source,
      compatibilityDate: "2026-11-08",
      r2Buckets: ["TRANSCRIPTS"],
      durableObjects: { INDEX: { className: "TranscriptIndex", useSQLite: true } },
    }),
  );
  try {
    const client = await worker.getWorker();
    const podcastUuid = "063f94b0-7ed9-0137-f540-17da1cd0d495";
    const episodeUuid = "5a7e165a-f11e-4dde-81a6-c1946110e5ff";
    const send = (path: string, value: unknown) =>
      client.fetch("https://index.invalid" + path, { method: "POST", body: JSON.stringify(value) });
    await send("/scope", [{ uuid: podcastUuid, title: "Test show" }]);
    const original = "WEBVTT\n\n00:00:41.000 --> 00:00:45.000\nTalking about retitrutide.\n";
    const document = {
      podcastUuid,
      podcastTitle: "Test show",
      episodeUuid,
      episodeTitle: "Weekly recap",
      published: "",
      source: "https://example.com/fixture.vtt",
      mediaType: "text/vtt",
      original,
      passages: transcriptPassages(original, "text/vtt"),
    };
    expect(await (await send("/import", document)).json()).toMatchObject({ status: "indexed" });
    expect(await (await send("/import", document)).json()).toMatchObject({ status: "unchanged" });
    const exact = await (
      await client.fetch("https://index.invalid/search?q=retatrutid&fuzzy=false")
    ).json();
    expect(exact).toMatchObject({ hits: [] });
    const fuzzy = await (await client.fetch("https://index.invalid/search?q=retatrutid")).json();
    expect(fuzzy).toMatchObject({ hits: [{ startSeconds: 41, endSeconds: 45, episodeUuid }] });
    const status = async () => (await client.fetch("https://index.invalid/status")).json();
    const counts = { indexedEpisodes: 1, indexedPodcasts: 1 };
    expect(await status()).toMatchObject(counts);
    const longer = original + "\n00:02:00.000 --> 00:02:05.000\nA second passage.\n";
    const passages = transcriptPassages(longer, "text/vtt");
    await send("/import", { ...document, original: longer, passages });
    expect(await status()).toMatchObject(counts);
    expect(await status()).not.toHaveProperty("indexedPassages");
    const rows = (await (await client.fetch("https://index.invalid/rows-read")).json()) as {
      queue: number;
      status: number;
    };
    expect(rows.queue).toBeLessThan(10);
    expect(rows.status).toBeLessThan(10);
    await send("/scope", []);
    expect(
      await (await client.fetch("https://index.invalid/search?q=retatrutid")).json(),
    ).toMatchObject({ hits: [] });
  } finally {
    await worker.dispose();
  }
}, 15_000);
