import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  downloadTranscript,
  episodeLinks,
  transcriptCatalog,
  type Podcast,
} from "./src/transcript-documents";

const [mode, directory, source] = Bun.argv.slice(2);
if (!directory || !source || !["prepare", "upload"].includes(mode))
  throw new Error(
    "Usage: bun prepare-transcripts.ts prepare DIRECTORY SHOWS.json | upload DIRECTORY WORKER_ORIGIN",
  );
await mkdir(directory, { recursive: true });

if (mode === "prepare") {
  const podcasts = (await Bun.file(source).json()) as Podcast[];
  const items = [];
  let episodes = 0;
  let catalogFailures = 0;
  for (let index = 0; index < podcasts.length; index += 6) {
    await Promise.all(
      podcasts.slice(index, index + 6).map(async (podcast) => {
        const entries = await transcriptCatalog(podcast).catch(() => undefined);
        if (!entries) {
          catalogFailures++;
          return;
        }
        episodes += entries.length;
        for (const episode of entries)
          if (episodeLinks(episode).length) items.push({ podcast, episode });
      }),
    );
  }
  items.sort((a, b) => (b.episode.published ?? "").localeCompare(a.episode.published ?? ""));
  console.log({ podcasts: podcasts.length, catalogFailures, episodes, candidates: items.length });
  let prepared = 0;
  let unavailable = 0;
  for (let index = 0; index < items.length; index += 8) {
    await Promise.all(
      items.slice(index, index + 8).map(async ({ podcast, episode }) => {
        const path = join(directory, podcast.uuid + "-" + episode.uuid + ".json");
        if (await Bun.file(path).exists()) {
          prepared++;
          return;
        }
        const document = await downloadTranscript(podcast, episode);
        if (!document) {
          unavailable++;
          return;
        }
        await Bun.write(path, JSON.stringify(document));
        prepared++;
      }),
    );
    if ((index + 8) % 80 === 0) console.log({ prepared, unavailable });
  }
  console.log({ prepared, unavailable });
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
  if (!scope.ok) throw new Error("Medical folder sync failed HTTP " + scope.status);
  const files = (await readdir(directory)).filter((name) => /^[0-9a-f-]{73}\.json$/i.test(name));
  let uploaded = 0;
  let failed = 0;
  for (let index = 0; index < files.length; index += 3) {
    await Promise.all(
      files.slice(index, index + 3).map(async (filename) => {
        const response = await fetch(url, {
          method: "POST",
          headers,
          body: Bun.file(join(directory, filename)),
          redirect: "manual",
          signal: AbortSignal.timeout(20000),
        }).catch(() => undefined);
        if (response?.ok) uploaded++;
        else failed++;
      }),
    );
    if ((index + 3) % 60 === 0) console.log({ uploaded, failed });
  }
  console.log({ uploaded, failed });
  if (failed || !uploaded) process.exitCode = 1;
}
