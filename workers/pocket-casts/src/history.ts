import { AwsClient } from "aws4fetch";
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
  durationSeconds?: number | null;
  playedUpToSeconds?: number | null;
  playingStatus?: number | null;
};

type Snapshot = { key: string; syncedAt: string; count: number; playbackEnriched?: boolean };
type YearSnapshot = Snapshot & { year: number };
const historyColumns = ["episodeUuid", "podcastUuid", "title", "modifiedAt"];
const playbackColumns = ["durationSeconds", "playedUpToSeconds", "playingStatus"] as const;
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
      ...playbackColumns.map((name) => ({
        name,
        type: "INT32" as const,
        nullable: true,
        data: rows.map((row) => row[name] ?? null),
      })),
    ],
  });
  const syncedAt = new Date().toISOString();
  const key = `${root}/${year}/${syncedAt}-${crypto.randomUUID()}.parquet`;
  await bucket.put(key, bytes);
  const snapshot = { key, syncedAt, count: rows.length, playbackEnriched: true };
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
    columns: snapshot.playbackEnriched ? [...historyColumns, ...playbackColumns] : historyColumns,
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
    columns: snapshot.playbackEnriched ? [...historyColumns, ...playbackColumns] : historyColumns,
    ...(podcastUuid ? { filter: { podcastUuid: { $eq: podcastUuid } } } : {}),
  }) as Promise<HistoryRow[]>;
}

const exportBucketName = "fixture-history-exports";
const maxExportBytes = 32 * 1024 * 1024;
const downloadSeconds = 15 * 60;

export const historyExportBinding = Symbol("Pocket Casts export bucket");

export type ExportCredentials = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export async function createHistoryExport(
  archive: R2Bucket,
  exports: R2Bucket,
  credentials: ExportCredentials,
  snapshots: YearSnapshot[],
  podcastUuid: string | undefined,
  gzip: boolean,
) {
  let count = 0;
  let rawBytes = 0;
  const encoder = new TextEncoder();
  const years = snapshots[Symbol.iterator]();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (let next = years.next(); !next.done; next = years.next()) {
        const rows = await archiveRows(archive, next.value, podcastUuid);
        if (!rows.length) continue;
        const bytes = encoder.encode(rows.map((row) => JSON.stringify(row) + "\n").join(""));
        rawBytes += bytes.byteLength;
        if (rawBytes > maxExportBytes) throw new RangeError("Export exceeds the size limit.");
        count += rows.length;
        controller.enqueue(bytes);
        return;
      }
      controller.close();
    },
  });
  const body = await new Response(
    gzip ? stream.pipeThrough(new CompressionStream("gzip")) : stream,
  ).arrayBuffer();
  const format = gzip ? "ndjson.gz" : "ndjson";
  const filename = `pocket-casts-history.${format}`;
  const key = `downloads/${crypto.randomUUID()}/${filename}`;
  const object = await exports.put(key, body, {
    httpMetadata: {
      contentType: gzip ? "application/gzip" : "application/x-ndjson; charset=utf-8",
      contentDisposition: `attachment; filename="${filename}"`,
      cacheControl: "private, no-store",
    },
  });
  if (!object) throw new Error("Pocket Casts export could not be stored.");
  const signer = new AwsClient({ ...credentials, service: "s3", region: "auto" });
  const target = new URL(
    `https://${credentials.accountId}.r2.cloudflarestorage.com/${exportBucketName}/${key}`,
  );
  target.searchParams.set("X-Amz-Expires", String(downloadSeconds));
  const now = new Date();
  const datetime = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const signed = await signer.sign(target.href, {
    method: "GET",
    aws: { signQuery: true, datetime },
  });
  // SigV4 timestamps have second precision.
  const expiresAt = new Date(
    Math.floor(now.getTime() / 1000) * 1000 + downloadSeconds * 1000,
  ).toISOString();
  return {
    url: signed.url,
    expiresAt,
    format,
    count,
    snapshots: snapshots.map(({ year, syncedAt }) => ({ year, syncedAt })),
  };
}
