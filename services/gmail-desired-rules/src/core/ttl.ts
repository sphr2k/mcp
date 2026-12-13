// TTL cleanup decision logic (pure). The GAS runtime feeds it Gmail data; it never decides on threads,
// never deletes permanently, never touches spam: the caller only moves single messages to the trash.
import { isUserLabel, has } from "./util.ts";
import type { TtlRule } from "./rules.ts";

declare const TTL_SELF_ADDRESSES: string[];
export const TTL_CONFLICT_RE = /rechnung|invoice|beleg|receipt|vertr(a|ä)g|contract/i;

/** Gmail search syntax: "TTL/7d" -> "ttl-7d", spaces -> "-", lower case. */
export function ttlLabelToken(name: string): string {
  return '"' + name.toLowerCase().replace(/[/ ]/g, "-") + '"';
}

export interface TtlWindow {
  now: number;
  lookbackDays: number;
}

/** search for due mail of one TTL label. Everything Gmail can decide itself is in the query (age, star, trash/spam,
 *  protected + conflict labels, guard), so only real candidates cost a messages.get. With a window, only mail whose
 *  TTL became due within the last lookbackDays (mail date in [now-days-lookback, now-days]) - stateless + idempotent. */
export function ttlQuery(
  name: string,
  days: number,
  protectedL: string[],
  guard: string,
  win?: TtlWindow,
  conflictL?: string[],
): string {
  const excl: string[] = [];
  protectedL.concat(conflictL || []).forEach((p) => {
    if (excl.indexOf(p) < 0) excl.push(p);
  });
  let q = "label:" + ttlLabelToken(name) + " older_than:" + days + "d";
  if (win && win.lookbackDays > 0) {
    const due = Math.floor((win.now - days * 86400000) / 1000);
    q += " after:" + (due - win.lookbackDays * 86400) + " before:" + due;
  }
  return (
    q +
    " -is:starred -in:trash -in:spam" +
    excl.map((p) => " -label:" + ttlLabelToken(p)).join("") +
    " -(" +
    guard +
    ")"
  );
}

/** threads where the mailbox owner wrote something (one cheap threads.list instead of a threads.get per candidate) */
export function sentThreadsQuery(win?: TtlWindow, maxDays?: number): string {
  let q = "{in:sent from:me " + TTL_SELF_ADDRESSES.map((a) => "from:" + a).join(" ") + "}";
  // a reply only counts if it is >= own date - 1 day; with a window the oldest relevant mail is now-maxDays-lookback
  if (win && win.lookbackDays > 0 && maxDays)
    q += " after:" + Math.floor((win.now - (maxDays + win.lookbackDays + 1) * 86400000) / 1000);
  return q;
}

/** Gmail API quota units per call (per-user limit 15000/min) */
export const QUOTA_UNITS: { [op: string]: number } = {
  "labels.list": 1,
  "messages.list": 5,
  "messages.get": 5,
  "threads.list": 10,
  "threads.get": 10,
  "messages.trash": 5,
};

export function isRetryable(e: any): boolean {
  return /quota|rate ?limit|ratelimit|too many|429|user-rate|backend error|internal error|50[03]|service invoked too many/i.test(
    String((e && e.message) || e),
  );
}

export interface Throttle {
  call<T>(op: string, fn: () => T): T;
  stats: { units: number; sleptMs: number; retries: number };
}

/** sliding one-minute unit budget + exponential backoff on quota/5xx errors; clock/sleep injected (GAS: Date.now / Utilities.sleep) */
export function makeThrottle(
  perMin: number,
  clock: () => number,
  sleep: (ms: number) => void,
  tries?: number,
): Throttle {
  const used: { t: number; u: number }[] = [];
  const stats = { units: 0, sleptMs: 0, retries: 0 };
  const maxTries = tries || 6;
  const inWindow = () => {
    const cut = clock() - 60000;
    while (used.length && used[0].t <= cut) used.shift();
    let sum = 0;
    for (const x of used) sum += x.u;
    return sum;
  };
  const pause = (ms: number) => {
    sleep(ms);
    stats.sleptMs += ms;
  };
  function call<T>(op: string, fn: () => T): T {
    const u = QUOTA_UNITS[op] || 5;
    while (used.length && inWindow() + u > perMin)
      pause(Math.max(50, used[0].t + 60000 - clock() + 10));
    for (let i = 0; ; i++) {
      used.push({ t: clock(), u });
      stats.units += u;
      try {
        return fn();
      } catch (e) {
        if (!isRetryable(e) || i >= maxTries - 1) throw e;
        stats.retries++;
        pause(Math.min(64000, 1000 * Math.pow(2, i)) + (clock() % 500)); // jitter from the clock (deterministic code, no RNG)
      }
    }
  }
  return { call, stats };
}

export interface SafetyCtx {
  sorting: { [l: string]: boolean };
  inboxOk: TtlRule[];
  ttl: { [n: string]: number };
  protectedL: string[];
  conflictL: string[];
}

/** conflictL: RULES.ttl.conflict_labels (derived at build: protected + labels only set by rules without ttl) */
export function safetyCtx(
  ttlRules: TtlRule[],
  ttlLabels: { [n: string]: number },
  protectedL: string[],
  conflictL: string[],
): SafetyCtx {
  const sorting: { [l: string]: boolean } = {},
    inboxOk: TtlRule[] = [];
  for (const r of ttlRules) {
    if (r.label) sorting[r.label] = true;
    if (!r.archive) inboxOk.push(r); // rules that leave their mail in the inbox (informational; inbox mail outside Promotions is never deleted)
  }
  return { sorting, inboxOk, ttl: ttlLabels, protectedL, conflictL: conflictL || [] };
}

export interface TMsg {
  id: string;
  threadId?: string;
  internalDate: string | number;
  labelIds?: string[];
  payload?: { headers?: { name: string; value: string }[] };
}

export function header(m: TMsg, name: string): string {
  const hs = (m.payload && m.payload.headers) || [];
  for (const h of hs) if (h.name === name) return h.value;
  return "";
}

/** pre-check on the search hit: returns a skip reason or the effective TTL in days */
export function precheck(
  ids: string[],
  protectedIds: { [id: string]: boolean },
  ttlIdToDays: { [id: string]: number },
  internalDate: number,
  now: number,
): string | number {
  if (ids.indexOf("STARRED") >= 0 || ids.indexOf("TRASH") >= 0) return "starred";
  if (ids.some((x) => protectedIds[x])) return "protected";
  let maxDays = 0;
  for (const x of ids) if (ttlIdToDays[x] && ttlIdToDays[x] > maxDays) maxDays = ttlIdToDays[x];
  if (maxDays === 0) return "no-ttl";
  if ((now - internalDate) / 86400000 < maxDays) return "young"; // several TTLs: the longest wins
  return maxDays;
}

/** names = label NAMES of the message (system ids unchanged). getThread: lazy thread fetch (metadata), only called last. */
export function safety(
  m: TMsg,
  names: string[],
  ctx: SafetyCtx,
  getThread: () => { messages?: TMsg[] } | null,
): string | null {
  const isTtl = (n: string) => n === "TTL" || has(ctx.ttl, n);
  const user = names.filter((n) => isUserLabel(n) && !isTtl(n));
  if (
    user.some(
      (n) =>
        ctx.conflictL.indexOf(n) >= 0 || ctx.protectedL.indexOf(n) >= 0 || TTL_CONFLICT_RE.test(n),
    )
  )
    return "conflict";
  if (user.length > 1 || user.some((n) => !ctx.sorting[n])) return "extra-labels";
  // inbox mail is only deletable in the Promotions tab - everything else in the inbox is skipped, no exceptions
  // (non-archive TTL rules leave mail in the inbox; that mail waits until it leaves the inbox or is in Promotions)
  if (names.indexOf("INBOX") >= 0 && names.indexOf("CATEGORY_PROMOTIONS") < 0) return "inbox";
  const thread = m.threadId ? getThread() : null;
  if (thread) {
    const mine = Number(m.internalDate);
    const replied = (thread.messages || []).some((x) => {
      if (x.id === m.id) return false;
      const fromSelf =
        (x.labelIds || []).indexOf("SENT") >= 0 ||
        TTL_SELF_ADDRESSES.some((a) => header(x, "From").toLowerCase().indexOf(a) >= 0);
      return fromSelf && Number(x.internalDate) >= mine - 86400000;
    });
    if (replied) return "self-replied";
  }
  return null;
}
