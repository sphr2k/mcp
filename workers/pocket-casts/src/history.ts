import { parquetReadObjects } from "hyparquet/src/index.js";
import { parquetWriteBuffer } from "hyparquet-writer/src/index.js";

export const historyBinding = Symbol("Pocket Casts history");
export const firstHistoryYear = 2018;
const root = "history/v1";

export type HistoryRow = {
  episodeUuid: string;
  podcastUuid: string;
  title: string;
  modifiedAt: string;
};

type Snapshot = { key: string; syncedAt: string; count: number };
type YearSnapshot = Snapshot & { year: number };
const pointer = (year: number) => `${root}/${year}/latest.json`;

export function historyYear(value: number, current = new Date().getUTCFullYear()) {
  if (!Number.isInteger(value) || value < firstHistoryYear || value > current) return undefined;
  return value;
}

export async function publishYear(
  bucket: R2Bucket,
  year: number,
  load: (year: number) => Promise<HistoryRow[]>,
) {
  const prior = await bucket.head(pointer(year));
  const rows = await load(year);
  const bytes = parquetWriteBuffer({
    columnData: [
      { name: "episodeUuid", type: "STRING", data: rows.map((row) => row.episodeUuid) },
      { name: "podcastUuid", type: "STRING", data: rows.map((row) => row.podcastUuid) },
      { name: "title", type: "STRING", data: rows.map((row) => row.title) },
      { name: "modifiedAt", type: "STRING", data: rows.map((row) => row.modifiedAt) },
    ],
  });
  const syncedAt = new Date().toISOString();
  const key = `${root}/${year}/${syncedAt}-${crypto.randomUUID()}.parquet`;
  await bucket.put(key, bytes);
  const snapshot = { key, syncedAt, count: rows.length };
  // Publish only after the immutable data object exists. A concurrent sync can win.
  const published = await bucket.put(pointer(year), JSON.stringify(snapshot), {
    onlyIf: prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: "*" },
  });
  if (!published) {
    await bucket.delete(key);
    return { year, status: "superseded" };
  }
  return { year, status: "updated", syncedAt, count: rows.length };
}

export async function refreshHistory(
  bucket: R2Bucket,
  current: number,
  load: (year: number) => Promise<HistoryRow[]>,
) {
  const failures: number[] = [];
  for (let year = current; year >= firstHistoryYear; year--) {
    try {
      const existing = await bucket.head(pointer(year));
      const needsFinalRefresh =
        year === current - 1 && existing && existing.uploaded.getTime() < Date.UTC(current, 0, 1);
      if (year === current || !existing || needsFinalRefresh) await publishYear(bucket, year, load);
    } catch {
      failures.push(year);
    }
  }
  if (failures.length)
    throw new Error(`Pocket Casts history sync failed for ${failures.join(", ")}.`);
}

export async function readHistory(
  bucket: R2Bucket,
  year: number,
  offset: number,
  limit: number,
  podcastUuid?: string,
) {
  const manifest = await bucket.get(pointer(year));
  if (!manifest) return undefined;
  const snapshot = await manifest.json<Snapshot>();
  if (snapshot.count === 0)
    return { year, syncedAt: snapshot.syncedAt, entries: [], nextOffset: null };
  const parquet = await bucket.head(snapshot.key);
  if (!parquet) throw new Error("Pocket Casts history snapshot is missing.");
  const file = {
    byteLength: parquet.size,
    async slice(start: number, end = parquet.size) {
      if (end <= start) return new ArrayBuffer(0);
      const object = await bucket.get(snapshot.key, {
        range: { offset: start, length: end - start },
      });
      if (!object) throw new Error("Pocket Casts history snapshot is missing.");
      return object.arrayBuffer();
    },
  };
  const rows = await parquetReadObjects({
    file,
    columns: ["episodeUuid", "podcastUuid", "title", "modifiedAt"],
    ...(podcastUuid
      ? { filter: { podcastUuid: { $eq: podcastUuid } } }
      : {
          rowStart: Math.min(offset, snapshot.count),
          rowEnd: Math.min(offset + limit + 1, snapshot.count),
        }),
  });
  const page = podcastUuid ? rows.slice(offset, offset + limit + 1) : rows;
  return {
    year,
    syncedAt: snapshot.syncedAt,
    entries: page.slice(0, limit),
    nextOffset: page.length > limit ? offset + limit : null,
  };
}

export async function archiveSnapshots(bucket: R2Bucket, fromYear: number, toYear: number) {
  const years = Array.from({ length: toYear - fromYear + 1 }, (_, index) => toYear - index);
  const snapshots: YearSnapshot[] = [];
  const missingYears: number[] = [];
  for (const year of years) {
    const object = await bucket.get(pointer(year));
    if (object) snapshots.push({ year, ...(await object.json<Snapshot>()) });
    else missingYears.push(year);
  }
  return { snapshots, missingYears };
}

export async function archiveRows(bucket: R2Bucket, snapshot: YearSnapshot, podcastUuid?: string) {
  const object = await bucket.get(snapshot.key);
  if (!object) throw new Error("Pocket Casts history snapshot is missing.");
  const bytes = await object.arrayBuffer();
  const file = {
    byteLength: bytes.byteLength,
    async slice(start: number, end?: number) {
      return bytes.slice(start, end);
    },
  };
  if (snapshot.count === 0) return [];
  return parquetReadObjects({
    file,
    columns: ["episodeUuid", "podcastUuid", "title", "modifiedAt"],
    ...(podcastUuid ? { filter: { podcastUuid: { $eq: podcastUuid } } } : {}),
  }) as Promise<HistoryRow[]>;
}

const downloadPath = "/mcp/history-export/";
const ticketPrefix = "history/exports/";
type ExportTicket = {
  snapshots: YearSnapshot[];
  podcastUuid?: string;
  gzip: boolean;
};

export const historyDownloadOrigin = Symbol("Pocket Casts download origin");

export async function createHistoryExport(
  bucket: R2Bucket,
  origin: string,
  snapshots: YearSnapshot[],
  podcastUuid: string | undefined,
  gzip: boolean,
) {
  let count = 0;
  for (const snapshot of snapshots) {
    count += podcastUuid
      ? (await archiveRows(bucket, snapshot, podcastUuid)).length
      : snapshot.count;
  }
  const expiry = Date.now() + 15 * 60_000;
  const id = `${expiry}-${crypto.randomUUID()}`;
  const ticket: ExportTicket = { snapshots, podcastUuid, gzip };
  await bucket.put(ticketPrefix + id, JSON.stringify(ticket));
  return {
    url: new URL(downloadPath + id, origin).href,
    expiresAt: new Date(expiry).toISOString(),
    format: gzip ? "ndjson.gz" : "ndjson",
    count,
    snapshots: snapshots.map(({ year, syncedAt }) => ({ year, syncedAt })),
  };
}

export async function pruneHistoryExports(bucket: R2Bucket, now: number) {
  const page = await bucket.list({ prefix: ticketPrefix, limit: 1000 });
  const expired = page.objects
    .filter(({ key }) => Number(key.slice(ticketPrefix.length, ticketPrefix.length + 13)) <= now)
    .map(({ key }) => key);
  if (expired.length) await bucket.delete(expired);
}

export async function downloadHistory(request: Request, bucket: R2Bucket | undefined) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith(downloadPath)) return undefined;
  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
  if (request.method !== "GET")
    return new Response(null, { status: 405, headers: { ...headers, Allow: "GET" } });
  if (!bucket) return new Response(null, { status: 503, headers });
  const id = path.slice(downloadPath.length);
  const match = /^(\d{13})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(id);
  if (!match || Number(match[1]) <= Date.now()) return new Response(null, { status: 404, headers });
  const object = await bucket.get(ticketPrefix + id);
  if (!object) return new Response(null, { status: 404, headers });
  const { snapshots, podcastUuid, gzip } = await object.json<ExportTicket>();
  // Check that every pinned object exists before sending headers.
  for (const snapshot of snapshots) {
    if (!(await bucket.head(snapshot.key))) return new Response(null, { status: 503, headers });
  }
  const encoder = new TextEncoder();
  const years = snapshots[Symbol.iterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (let next = years.next(); !next.done; next = years.next()) {
        const rows = await archiveRows(bucket, next.value, podcastUuid);
        if (!rows.length) continue;
        controller.enqueue(encoder.encode(rows.map((row) => JSON.stringify(row) + "\n").join("")));
        return;
      }
      controller.close();
    },
  });
  return new Response(gzip ? body.pipeThrough(new CompressionStream("gzip")) : body, {
    headers: {
      ...headers,
      "Content-Type": gzip ? "application/gzip" : "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="pocket-casts-history.ndjson${gzip ? ".gz" : ""}"`,
    },
  });
}
