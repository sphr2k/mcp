// Apps Script runtime (built as Code.gs by the publication service).
//  - daily():   read-only filter drift check (log only) + TTL cleanup (CONFIG.DRY_RUN=true -> log only)
//  - NO filter or label writes from here: the publication service applies filters.
//  - rules are embedded at build time (var RULES), no YAML at runtime.
import type { Compiled } from "../core/rules.ts";
import { computePlan, liveView, planLog, actsShort, guardOut, type Plan } from "../core/plan.ts";
import {
  ttlQuery,
  sentThreadsQuery,
  makeThrottle,
  type Throttle,
  safetyCtx,
  safety,
  precheck,
  header,
  type TMsg,
  type TtlWindow,
} from "../core/ttl.ts";

declare const Gmail: any, LockService: any, ScriptApp: any, Utilities: any;
declare const CONFIG: {
  DRY_RUN: boolean;
  TRIGGER_HOUR: number;
  MAX_TRASH_PER_RUN: number;
  SYNC_MODE: string;
  EXPLAIN_RULE: string;
  VERBOSE: boolean;
  LOOKBACK_DAYS?: number;
};
declare const RULES: Compiled;
declare const BUILD: { commit: string; built: string; yaml_sha256: string };

function sha256Hex(s: string): string {
  const bytes: number[] = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    s,
    Utilities.Charset.UTF_8,
  );
  return bytes.map((b) => ("0" + (b & 0xff).toString(16)).slice(-2)).join("");
}

function fetchLive(): { filters: any[]; labels: any[] } {
  const f = Gmail.Users.Settings.Filters.list("me") || {};
  const l = Gmail.Users.Labels.list("me") || {};
  return { filters: f.filter || [], labels: l.labels || [] };
}

export function driftCheck(verbose: boolean): { plan: Plan; line: string; text: string } {
  const live = fetchLive();
  const managed: { [h: string]: boolean } = {};
  RULES.managed_sha256.forEach((h) => {
    managed[h] = true;
  });
  const p = computePlan(
    RULES.filters,
    RULES.labels,
    live.filters,
    live.labels,
    (fp) => !!managed[sha256Hex(fp)],
  );
  const text = planLog(p, RULES, verbose);
  const inSync = !p.create.length && !p.del.length && !p.missingLabels.length;
  const line =
    (inSync ? "in sync" : "DRIFT") +
    ": +" +
    p.create.length +
    " -" +
    p.del.length +
    " =" +
    p.keep.length +
    " ?" +
    p.unmanaged.length +
    " labels+" +
    p.missingLabels.length;
  console.log(
    "[drift check, read-only] rules " +
      RULES.source.commit +
      " (" +
      RULES.source.rules +
      " rules / " +
      RULES.filters.length +
      " filters) vs live " +
      live.filters.length +
      " filters\n" +
      text +
      (inSync
        ? ""
        : "\n  -> apply from the box: gmctl ds plan / gmctl ds apply --yes (GAS never writes filters)"),
  );
  return { plan: p, line, text };
}

export interface TtlResult {
  dryRun: boolean;
  due: number;
  skipped: number;
  skipReasons: { [k: string]: number };
  missingLabels: string[];
  trashed: number;
  aborted?: boolean;
  scanned: number;
  total: number;
  partial: boolean;
  lookbackDays: number;
  units: number;
  retries: number;
}
export interface TtlOpts {
  lookbackDays?: number;
  budgetMs?: number;
  unitsPerMin?: number;
}

const LIST_CAP = 20000; // ids per run (listing is cheap: 5 units / 500 ids)
const SENT_PAGES_CAP = 40; // 40 x 500 sent threads

function listIds(
  T: Throttle,
  q: string,
  cap: number,
  deadline: number,
): { ids: string[]; complete: boolean } {
  const out: string[] = [];
  let token: string | null = null;
  do {
    const r: any = T.call("messages.list", () =>
      Gmail.Users.Messages.list("me", {
        q: q,
        maxResults: 500,
        pageToken: token,
        includeSpamTrash: false,
      }),
    );
    ((r && r.messages) || []).forEach((m: any) => out.push(m.id));
    token = (r && r.nextPageToken) || null;
  } while (token && out.length < cap && Date.now() < deadline);
  return { ids: out, complete: !token };
}

/** TTL cleanup. Quota-safe: everything decidable by search is in the query, one messages.get per real candidate,
 *  threads.get only for threads the mailbox owner wrote in (one threads.list), unit throttle + backoff, time budget (partial = says so).
 *  opts.lookbackDays > 0: only mail whose TTL became due within the last N days (daily); 0/undefined: whole backlog. */
export function runTtl(
  dryRun: boolean,
  maxPerRun: number,
  verbose: boolean,
  opts?: TtlOpts,
): TtlResult {
  if (dryRun !== false) dryRun = true; // anything but an explicit false is a dry run
  maxPerRun = maxPerRun || 200;
  const o = opts || {};
  const start = Date.now(),
    deadline = start + (o.budgetMs || 270000);
  const T = makeThrottle(
    o.unitsPerMin || 6000,
    () => Date.now(),
    (ms) => Utilities.sleep(ms),
  );
  const cfg = RULES.ttl;
  const TTL = cfg.labels,
    PROTECTED = cfg.protected_labels,
    GUARD = cfg.guard_query;
  if (!Object.keys(TTL).length) throw new Error("TTL: no TTL labels in RULES");
  if (!GUARD) throw new Error("TTL: guard query missing in RULES - refusing to run");
  const win: TtlWindow = { now: start, lookbackDays: o.lookbackDays || 0 };
  const idByName: { [n: string]: string } = {},
    nameById: { [id: string]: string } = {};
  ((T.call("labels.list", () => Gmail.Users.Labels.list("me")) || {}).labels || []).forEach(
    (l: any) => {
      idByName[l.name] = l.id;
      nameById[l.id] = l.name;
    },
  );
  const ttlIdToDays: { [id: string]: number } = {},
    protectedIds: { [id: string]: boolean } = {};
  Object.keys(TTL).forEach((n) => {
    if (idByName[n]) ttlIdToDays[idByName[n]] = TTL[n];
  });
  PROTECTED.forEach((n) => {
    if (idByName[n]) protectedIds[idByName[n]] = true;
  });
  const CONFLICT = cfg.conflict_labels || [];
  if (!cfg.conflict_labels)
    throw new Error("TTL: conflict labels missing in RULES - refusing to run");
  const ctx = safetyCtx(RULES.ttlRules, TTL, PROTECTED, CONFLICT);
  const reasons: { [k: string]: number } = {},
    threads: { [id: string]: any } = {};
  const candidates: {
    [id: string]: { days: number; date: string; from: string; subject: string };
  } = {};
  const missing: string[] = [];
  let skipped = 0,
    partial = false;
  const skip = (why: string) => {
    skipped++;
    reasons[why] = (reasons[why] || 0) + 1;
  };
  // 1) search: ids only
  const hits: string[] = [],
    seen: { [id: string]: boolean } = {};
  let maxDays = 0;
  Object.keys(TTL).forEach((name) => {
    if (!idByName[name]) {
      missing.push(name);
      return;
    }
    if (TTL[name] > maxDays) maxDays = TTL[name];
    const r = listIds(
      T,
      ttlQuery(name, TTL[name], PROTECTED, GUARD, win, CONFLICT),
      LIST_CAP - hits.length,
      deadline,
    );
    if (!r.complete) partial = true;
    r.ids.forEach((id) => {
      if (!seen[id]) {
        seen[id] = true;
        hits.push(id);
      }
    });
  });
  // 2) threads the mailbox owner wrote in (instead of a threads.get per candidate)
  const sent: { [tid: string]: boolean } = {};
  let sentComplete = true;
  if (hits.length) {
    let token: string | null = null,
      pages = 0;
    const q = sentThreadsQuery(win, maxDays);
    do {
      const r: any = T.call("threads.list", () =>
        Gmail.Users.Threads.list("me", {
          q: q,
          maxResults: 500,
          pageToken: token,
          includeSpamTrash: false,
        }),
      );
      ((r && r.threads) || []).forEach((t: any) => {
        sent[t.id] = true;
      });
      token = (r && r.nextPageToken) || null;
    } while (token && ++pages < SENT_PAGES_CAP && Date.now() < deadline);
    if (token) sentComplete = false; // unknown -> fall back to threads.get for every candidate (safe, just costlier)
  }
  // 3) one metadata get per hit, safety check, threads.get only if the mailbox owner wrote in that thread
  let scanned = 0;
  for (let i = 0; i < hits.length; i++) {
    if (Date.now() > deadline) {
      partial = true;
      break;
    }
    if (!dryRun && Object.keys(candidates).length > maxPerRun) break; // live: abort follows anyway
    const id = hits[i];
    const m: TMsg = T.call("messages.get", () =>
      Gmail.Users.Messages.get("me", id, {
        format: "metadata",
        metadataHeaders: ["Subject", "From"],
      }),
    );
    scanned++;
    const ids = m.labelIds || [];
    const pre = precheck(ids, protectedIds, ttlIdToDays, Number(m.internalDate), start);
    if (typeof pre === "string") {
      skip(pre);
      continue;
    }
    const getThread = () => {
      const tid = m.threadId as string;
      if (sentComplete && !sent[tid]) return null; // The owner never wrote in this thread
      if (!threads[tid])
        threads[tid] = T.call("threads.get", () =>
          Gmail.Users.Threads.get("me", tid, { format: "metadata", metadataHeaders: ["From"] }),
        );
      return threads[tid];
    };
    const why = safety(
      m,
      ids.map((x) => nameById[x] || x),
      ctx,
      getThread,
    );
    if (why) {
      skip(why);
      continue;
    }
    candidates[id] = {
      days: pre,
      date: new Date(Number(m.internalDate)).toISOString().slice(0, 10),
      from: header(m, "From"),
      subject: header(m, "Subject"),
    };
  }
  const ids = Object.keys(candidates);
  const shown = verbose ? 500 : 20;
  const lines = ids.slice(0, shown).map((id) => {
    const c = candidates[id];
    return "  TTL/" + c.days + "d | " + c.date + " | " + c.from + " | " + c.subject;
  });
  const rs = Object.keys(reasons)
    .sort()
    .map((k) => k + " " + reasons[k])
    .join(", ");
  const scope =
    win.lookbackDays > 0
      ? "window: due within the last " + win.lookbackDays + "d"
      : "window: whole backlog";
  const secs = Math.round((Date.now() - start) / 1000);
  console.log(
    (dryRun ? "[DRY RUN] " : "") +
      "TTL: " +
      (partial ? ">= " : "") +
      ids.length +
      " due, " +
      skipped +
      " skipped" +
      (rs ? " (" + rs + ")" : "") +
      (missing.length ? ", labels missing: " + missing.join(", ") : "") +
      "\n  scanned " +
      scanned +
      " of " +
      (partial ? "~" : "") +
      hits.length +
      " search hits" +
      (partial ? " (PARTIAL: time budget reached - counts are lower bounds)" : "") +
      "; " +
      scope +
      "; " +
      secs +
      "s, ~" +
      T.stats.units +
      " quota units, " +
      T.stats.retries +
      " retries" +
      (lines.length ? "\n" + lines.join("\n") : "") +
      (ids.length > shown
        ? "\n  … " + (ids.length - shown) + " more (planVerbose() lists up to 500)"
        : ""),
  );
  const res: TtlResult = {
    dryRun,
    due: ids.length,
    skipped,
    skipReasons: reasons,
    missingLabels: missing,
    trashed: 0,
    scanned,
    total: hits.length,
    partial,
    lookbackDays: win.lookbackDays,
    units: T.stats.units,
    retries: T.stats.retries,
  };
  if (ids.length > maxPerRun) {
    res.aborted = true;
    const msg =
      "TTL ABORT: " +
      (partial ? ">= " : "") +
      ids.length +
      " > MAX_TRASH_PER_RUN (" +
      maxPerRun +
      "). Nothing moved.";
    if (!dryRun) throw new Error(msg);
    console.log("[DRY RUN] live mode would stop here - " + msg);
    return res;
  }
  if (dryRun) return res;
  ids.forEach((id) => {
    T.call("messages.trash", () => Gmail.Users.Messages.trash("me", id));
    res.trashed++;
  }); // single message, never delete
  console.log("TTL: " + res.trashed + " messages moved to trash.");
  return res;
}

export function daily(): any {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(60 * 1000)) throw new Error("another run is still active");
  const out: { [k: string]: string } = {},
    errors: string[] = [];
  try {
    try {
      out.drift = driftCheck(CONFIG.VERBOSE).line;
    } catch (e: any) {
      errors.push("drift: " + e.message);
      out.drift = "ERROR";
    }
    try {
      const t = runTtl(CONFIG.DRY_RUN, CONFIG.MAX_TRASH_PER_RUN, CONFIG.VERBOSE, {
        lookbackDays: CONFIG.LOOKBACK_DAYS || 7,
      });
      out.ttl =
        (t.dryRun ? "DRY_RUN" : "LIVE") +
        ": due " +
        t.due +
        ", trashed " +
        t.trashed +
        ", skipped " +
        t.skipped +
        (t.aborted ? ", would abort" : "") +
        (t.partial ? ", partial " + t.scanned + "/" + t.total : "");
    } catch (e: any) {
      errors.push("ttl: " + e.message);
      out.ttl = "ERROR";
    }
  } finally {
    lock.releaseLock();
  }
  console.log("SUMMARY " + JSON.stringify(out) + " build=" + BUILD.commit);
  if (errors.length) throw new Error(errors.join(" | ")); // trigger failure e-mail
  return out;
}

function planInternal(verbose: boolean): any {
  const d = driftCheck(verbose);
  const t = runTtl(true, CONFIG.MAX_TRASH_PER_RUN * 100, verbose); // whole backlog, time-bounded
  console.log(
    "SUMMARY plan: " +
      d.line +
      " | TTL dry run: due " +
      (t.partial ? ">= " : "") +
      t.due +
      ", skipped " +
      t.skipped +
      (t.partial ? ", scanned " + t.scanned + " of ~" + t.total : ""),
  );
  return { drift: d.line, ttl: t };
}

export function planNow(): any {
  return planInternal(CONFIG.VERBOSE);
}
export function planVerbose(): any {
  return planInternal(true);
}

export function explainRule(name?: any): string {
  if (typeof name !== "string" || !name) name = CONFIG.EXPLAIN_RULE; // editor passes an event object / nothing
  if (!name)
    throw new Error(
      "set CONFIG.EXPLAIN_RULE = 'orders-carriers' (or call explainRule('orders-carriers'))",
    );
  const ds = RULES.filters.filter((d) => d.name === name || d.name === name + "#ttl");
  if (!ds.length) throw new Error("no rule named " + name);
  const live = fetchLive();
  const view = liveView(live.filters, live.labels);
  const src = RULES.rules.filter((r) => r.name === name)[0] || {};
  const out: string[] = [];
  ds.forEach((d) => {
    const hit = view.filter((l) => l.fp === d.fp)[0];
    out.push(
      d.name + " → " + actsShort(d.add, d.rem) + (hit ? "  [live " + hit.id + "]" : "  [NOT live]"),
    );
    if (src.purpose) out.push("  purpose: " + src.purpose);
    Object.keys(d.criteria).forEach((k) => {
      const v = d.criteria[k];
      out.push("  " + k + ": " + (v === true ? "true" : guardOut(v, RULES.guard)));
    });
  });
  if (RULES.guard && out.join("\n").indexOf("[guard]") >= 0) out.push("  [guard] = " + RULES.guard);
  console.log(out.join("\n"));
  return out.join("\n");
}

/** Run once by hand: consent + daily trigger (~TRIGGER_HOUR Europe/Berlin), idempotent. */
export function setup(): void {
  teardown();
  ScriptApp.newTrigger("daily").timeBased().everyDays(1).atHour(CONFIG.TRIGGER_HOUR).create();
  Gmail.Users.Labels.list("me");
  Gmail.Users.Settings.Filters.list("me");
  console.log(
    "daily trigger installed (~" +
      CONFIG.TRIGGER_HOUR +
      ":00 Europe/Berlin). DRY_RUN=" +
      CONFIG.DRY_RUN +
      " filters: read-only drift check (applied from the box)",
  );
}

export function teardown(): void {
  ScriptApp.getProjectTriggers().forEach((t: any) => {
    const h = t.getHandlerFunction();
    if (h === "daily" || h === "runTtlCleanup") ScriptApp.deleteTrigger(t);
  });
  console.log("triggers removed");
}

/** Show the build revision and checksum of the source YAML stored in the project. */
export function backupInfo(): any {
  console.log(
    "build " + BUILD.commit + " at " + BUILD.built + "; source YAML sha256 " + BUILD.yaml_sha256,
  );
  return BUILD;
}
