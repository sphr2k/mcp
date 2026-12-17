// Canary: does the pinned yt-dlp-ejs still solve the player YouTube serves today?
// Fetches the current player script, runs the solver on a sample `n` challenge and
// exits non-zero when it fails. Needs no video request, so it works from any runner.
// Usage: bun workers/youtube/canary.ts
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { readFileSync } from "node:fs";
import { buildSolverScript } from "./src/solver-script";

const vendor = (file: string) =>
  readFileSync(new URL(`./vendor/yt-dlp-ejs/${file}`, import.meta.url), "utf8");
const SAMPLE_N = "T1vLMs-QDHQYuCSCBk";

const iframe = await (await fetch("https://www.youtube.com/iframe_api")).text();
const playerId = iframe.match(/player\\\/([0-9a-f]{8})\\\//)?.[1];
if (!playerId) throw new Error("could not read the current player id from iframe_api");
const playerUrl = `https://www.youtube.com/s/player/${playerId}/player_ias_tcl.vflset/en_US/base.js`;
const res = await fetch(playerUrl);
if (!res.ok) throw new Error(`player fetch failed: ${res.status} ${playerUrl}`);
const player = await res.text();

const quickjs = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const runtime = quickjs.newRuntime();
runtime.setMemoryLimit(256 * 1024 * 1024);
runtime.setMaxStackSize(0);
const vm = runtime.newContext();
const input = vm.newString(
  JSON.stringify({
    type: "player",
    player,
    requests: [{ type: "n", challenges: [SAMPLE_N] }],
    output_preprocessed: false,
  }),
);
vm.setProp(vm.global, "__input", input);
input.dispose();
const started = Date.now();
const result = vm.evalCode(
  buildSolverScript(vendor("lib.min.js"), vendor("core.min.js")),
  "solver.js",
);
if (result.error) {
  throw new Error(`solver threw: ${JSON.stringify(vm.dump(result.error)).slice(0, 400)}`);
}
result.value.dispose();
const out = JSON.parse(vm.getString(vm.getProp(vm.global, "__out"))) as {
  type: string;
  error?: string;
  responses?: { type: string; data?: Record<string, string>; error?: string }[];
};
vm.dispose();
runtime.dispose();

const response = out.responses?.[0];
const solved = response?.data?.[SAMPLE_N];
if (out.type !== "result" || response?.type !== "result" || !solved || solved === SAMPLE_N) {
  console.error(
    JSON.stringify({ ok: false, playerId, error: out.error ?? response?.error ?? "no result" }),
  );
  process.exit(1);
}
console.log(
  JSON.stringify({ ok: true, playerId, playerBytes: player.length, solveMs: Date.now() - started }),
);
