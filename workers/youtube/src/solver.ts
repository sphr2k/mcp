// Solves YouTube's `n` and `sig` challenges with the pinned yt-dlp-ejs scripts.
// The JavaScript engine is injected (`SolveFn`): QuickJS-WASM in the Worker
// (solver-qjs.ts), a fake in tests. The preprocessed player is cached by player id, so
// only the first request for a new player pays for the full parse.
import type { FetchFn } from "./innertube";
import type { Store } from "./store";

export type SolveFn = (input: Record<string, unknown>) => Promise<SolverOutput>;

interface SolverResponse {
  type: "result" | "error";
  data?: Record<string, string>;
  error?: string;
}
export interface SolverOutput {
  type: "result" | "error";
  error?: string;
  responses?: SolverResponse[];
  preprocessed_player?: string;
}

export interface PlayerInfo {
  /** Signature timestamp the player request has to carry. */
  sts: number;
  /** The full player script, only present when it was not in the cache. */
  script?: string;
}

const PLAYER_TTL_SECONDS = 7 * 24 * 3600;
// tcl is the player variant yt-dlp solves TV clients with; the TV player's own
// transforms differ and give URLs YouTube rejects.
const playerUrl = (playerId: string) =>
  `https://www.youtube.com/s/player/${playerId}/player_ias_tcl.vflset/en_US/base.js`;
const key = (playerId: string) => `player:v1:${playerId}`;

interface CachedPlayer {
  sts: number;
  preprocessed: string;
}

async function readCache(store: Store, playerId: string): Promise<CachedPlayer | undefined> {
  const raw = await store.get(key(playerId));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedPlayer>;
    if (typeof parsed.sts === "number" && typeof parsed.preprocessed === "string") {
      return { sts: parsed.sts, preprocessed: parsed.preprocessed };
    }
  } catch {
    // fall through: treat a broken entry as missing
  }
  return undefined;
}

/** Signature timestamp for a player, from the cache or the player script. */
export async function loadPlayer(
  playerId: string,
  fetchFn: FetchFn,
  store: Store,
): Promise<PlayerInfo> {
  const cached = await readCache(store, playerId);
  if (cached) return { sts: cached.sts };
  const res = await fetchFn(playerUrl(playerId));
  if (!res.ok) throw new Error(`player fetch failed: ${res.status}`);
  const script = await res.text();
  const sts = Number(script.match(/signatureTimestamp\s*:\s*(\d{5,8})/)?.[1]);
  if (!Number.isFinite(sts)) throw new Error("player has no signatureTimestamp");
  return { sts, script };
}

export interface Challenges {
  n: string[];
  sig: string[];
}
export interface Solved {
  n: Record<string, string>;
  sig: Record<string, string>;
}

export async function solveChallenges(
  playerId: string,
  player: PlayerInfo,
  challenges: Challenges,
  deps: { solve: SolveFn; store: Store; fetchFn: FetchFn },
): Promise<Solved> {
  const requests: { type: "n" | "sig"; challenges: string[] }[] = [];
  if (challenges.n.length) requests.push({ type: "n", challenges: challenges.n });
  if (challenges.sig.length) requests.push({ type: "sig", challenges: challenges.sig });
  if (!requests.length) return { n: {}, sig: {} };

  const cached = player.script ? undefined : await readCache(deps.store, playerId);
  let output: SolverOutput | undefined;
  if (cached) {
    output = await deps.solve({
      type: "preprocessed",
      preprocessed_player: cached.preprocessed,
      requests,
    });
    if (output.type === "error") {
      // A stale or damaged cache entry: drop it and solve from the full player.
      await deps.store.delete(key(playerId));
      output = undefined;
    }
  }
  if (!output) {
    const script = player.script ?? (await loadPlayer(playerId, deps.fetchFn, deps.store)).script;
    if (!script) throw new Error("player script unavailable");
    output = await deps.solve({
      type: "player",
      player: script,
      requests,
      output_preprocessed: true,
    });
    if (output.type === "error") throw new Error(`solver failed: ${output.error ?? "unknown"}`);
    if (output.preprocessed_player) {
      await deps.store.put(
        key(playerId),
        JSON.stringify({ sts: player.sts, preprocessed: output.preprocessed_player }),
        PLAYER_TTL_SECONDS,
      );
    }
  }

  const solved: Solved = { n: {}, sig: {} };
  const responses = output.responses ?? [];
  requests.forEach((request, i) => {
    const response = responses[i];
    if (response?.type !== "result" || !response.data) {
      throw new Error(
        `solver could not solve the ${request.type} challenge: ${response?.error ?? "no result"}`,
      );
    }
    Object.assign(solved[request.type], response.data);
  });
  return solved;
}
