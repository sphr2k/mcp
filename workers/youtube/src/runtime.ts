// Wires the real dependencies: egress fetch for IP-bound media, the store and the
// QuickJS solver (loaded on first use, so the solver's bundler imports stay out of tests).
import { mediaFetch } from "./egress";
import type { Env } from "./env";
import type { SolveFn } from "./solver";
import { createStore } from "./store";
import type { StreamDeps } from "./streams";

const lazySolve: SolveFn = async (input) => (await import("./solver-qjs")).qjsSolve(input);

export function streamDeps(env: Env): StreamDeps {
  return { fetchFn: mediaFetch(env), store: createStore(env), solve: lazySolve };
}
