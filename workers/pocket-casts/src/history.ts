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
