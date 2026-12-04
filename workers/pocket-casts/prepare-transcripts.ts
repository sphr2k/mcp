import { appendFile, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  downloadTranscript,
  episodeLinks,
  transcriptCatalog,
  type Podcast,
} from "./src/transcript-documents";

const [mode, directory, source] = Bun.argv.slice(2);
if (!directory || !source || !["prepare", "upload", "upload-watch"].includes(mode))
  throw new Error(
    "Usage: bun prepare-transcripts.ts prepare DIRECTORY SHOWS.json | upload[-watch] DIRECTORY WORKER_ORIGIN",
  );
await mkdir(directory, { recursive: true });

const orderPath = join(directory, "order.json");
const donePath = join(directory, "prepared.json");
const journalPath = join(directory, "uploaded.txt");
const isDocument = (name: string) => /^[0-9a-f-]{73}\.json$/i.test(name);
const documentName = (podcastUuid: string, episodeUuid: string) =>
  podcastUuid + "-" + episodeUuid + ".json";

async function writeAtomic(path: string, value: unknown) {
  const temp = path + ".tmp";
  await Bun.write(temp, JSON.stringify(value));
  await rename(temp, path);
}

async function pool<T>(items: T[], size: number, run: (item: T) => Promise<void>) {
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(items.length, size) }, async () => {
      while (index < items.length) await run(items[index++]);
    }),
  );
}

if (mode === "prepare") {
  await rm(donePath, { force: true });
  const podcasts = (await Bun.file(source).json()) as Podcast[];
  const items = [];
  let episodes = 0;
  let catalogFailures = 0;
  await pool(podcasts, 12, async (podcast) => {
    const entries = await transcriptCatalog(podcast).catch(() => undefined);
    if (!entries) {
      catalogFailures++;
      return;
    }
    episodes += entries.length;
    for (const episode of entries)
      if (episodeLinks(episode).length && isDocument(documentName(podcast.uuid, episode.uuid)))
        items.push({ podcast, episode });
  });
  items.sort((a, b) => (b.episode.published ?? "").localeCompare(a.episode.published ?? ""));
  const unique = [
    ...new Map(
      items.map((item) => [documentName(item.podcast.uuid, item.episode.uuid), item]),
    ).entries(),
  ];
  await writeAtomic(
    orderPath,
    unique.map(([name]) => name),
  );
  const inventory = {
    podcasts: podcasts.length,
    catalogFailures,
    episodes,
    candidates: unique.length,
  };
  console.log(inventory);
  let prepared = 0;
  let unavailable = 0;
  await pool(unique, 24, async ([name, { podcast, episode }]) => {
    const path = join(directory, name);
    if (await Bun.file(path).exists()) {
      prepared++;
    } else {
      const document = await downloadTranscript(podcast, episode);
      if (document) {
        await writeAtomic(path, document);
        prepared++;
      } else unavailable++;
    }
    if ((prepared + unavailable) % 500 === 0) console.log({ prepared, unavailable });
  });
  const result = { ...inventory, prepared, unavailable };
  await writeAtomic(donePath, result);
  console.log(result);
} else {
  const { MCP_ACCESS_CLIENT_ID, MCP_ACCESS_CLIENT_SECRET } = process.env;
  if (!MCP_ACCESS_CLIENT_ID || !MCP_ACCESS_CLIENT_SECRET)
    throw new Error("Provide the approved Gateway Access service credentials in the environment.");
  const url = new URL("/mcp/transcript-import", source);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".workers.dev"))
    throw new Error("Expected the HTTPS Pocket Casts Worker origin.");
  const headers = {
    "CF-Access-Client-Id": MCP_ACCESS_CLIENT_ID,
    "CF-Access-Client-Secret": MCP_ACCESS_CLIENT_SECRET,
    "Content-Type": "application/json",
  };
  const scope = await fetch(url.href + "/scope", { method: "POST", headers, redirect: "manual" });
  if (!scope.ok) throw new Error("Subscription scope refresh failed HTTP " + scope.status);
  const journal = Bun.file(journalPath);
  const seen = new Set(
    ((await journal.exists()) ? await journal.text() : "").split("\n").filter(isDocument),
  );
  const wait = mode === "upload-watch";
  let uploaded = 0;
  let failed = 0;
  let order: string[] | undefined;
  while (true) {
    const preparationComplete = wait && (await Bun.file(donePath).exists());
    if (!order && (await Bun.file(orderPath).exists())) order = await Bun.file(orderPath).json();
    const available = new Set((await readdir(directory)).filter(isDocument));
    const files = (order ?? [...available]).filter(
      (name) => available.has(name) && !seen.has(name),
    );
    await pool(files, 16, async (filename) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await fetch(url, {
          method: "POST",
          headers,
          body: Bun.file(join(directory, filename)),
          redirect: "manual",
          signal: AbortSignal.timeout(20000),
        }).catch(() => undefined);
        if (response?.ok) {
          await appendFile(journalPath, filename + "\n");
          uploaded++;
          break;
        }
        if (attempt === 2 || (response && response.status < 500 && response.status !== 429)) {
          failed++;
          break;
        }
        await Bun.sleep(200 * 2 ** attempt);
      }
      seen.add(filename);
      if ((uploaded + failed) % 500 === 0) console.log({ uploaded, failed });
    });
    if (!wait || (!files.length && preparationComplete)) break;
    if (!files.length) await Bun.sleep(3000);
  }
  console.log({ uploaded, failed });
  if (failed || (!uploaded && !seen.size)) process.exitCode = 1;
}
