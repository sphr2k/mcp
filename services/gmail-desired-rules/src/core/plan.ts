// desired filters vs live Gmail filters -> plan. Pure fingerprint match, no heuristics.
import { fingerprint, type Desired, type Compiled } from "./rules.ts";
import { uniqSorted, isUserLabel, FORBIDDEN_SYSTEM, norm, pyJson, pyStr } from "./util.ts";

export interface GFilter {
  id: string;
  criteria?: { [k: string]: any };
  action?: { addLabelIds?: string[]; removeLabelIds?: string[]; forward?: string };
}
export interface GLabel {
  id: string;
  name: string;
  type?: string;
}
export interface Live {
  id: string;
  criteria: { [k: string]: any };
  add: string[];
  rem: string[];
  forward: string | null;
  fp: string;
  raw: GFilter;
}
export interface Plan {
  keep: Desired[];
  create: Desired[];
  del: Live[];
  unmanaged: Live[];
  missingLabels: string[];
  undeclaredLabels: string[];
  badLive: Live[];
}

export function liveView(filters: GFilter[], labels: GLabel[]): Live[] {
  const id2name: { [id: string]: string } = {};
  for (const l of labels) id2name[l.id] = l.name;
  return filters.map((f) => {
    const a = f.action || {};
    const add = uniqSorted((a.addLabelIds || []).map((i) => id2name[i] || i));
    const rem = uniqSorted((a.removeLabelIds || []).map((i) => id2name[i] || i));
    const crit = f.criteria || {};
    return {
      id: f.id,
      criteria: crit,
      add,
      rem,
      forward: a.forward || null,
      fp: fingerprint(crit, add, rem),
      raw: f,
    };
  });
}

export function computePlan(
  desired: Desired[],
  declaredLabels: string[],
  filters: GFilter[],
  labels: GLabel[],
  isManaged: (fp: string) => boolean,
): Plan {
  const live = liveView(filters, labels);
  const byFp = new Map<string, Live[]>();
  for (const l of live) {
    if (!byFp.has(l.fp)) byFp.set(l.fp, []);
    byFp.get(l.fp)!.push(l);
  }
  const want = new Set<string>();
  const keep: Desired[] = [],
    create: Desired[] = [],
    del: Live[] = [],
    unmanaged: Live[] = [];
  let dupes: Live[] = [];
  for (const d of desired) {
    if (want.has(d.fp)) continue;
    want.add(d.fp);
    (byFp.has(d.fp) ? keep : create).push(d);
  }
  byFp.forEach((ls, fp) => {
    if (want.has(fp)) {
      dupes = dupes.concat(ls.slice(1));
      return;
    }
    for (const l of ls) (isManaged(fp) ? del : unmanaged).push(l);
  });
  const liveNames = new Set(labels.map((l) => l.name));
  const declared = new Set(declaredLabels);
  return {
    keep,
    create,
    del: del.concat(dupes),
    unmanaged,
    missingLabels: declaredLabels.filter((n) => !liveNames.has(n)),
    undeclaredLabels: labels
      .filter((l) => l.type === "user" && !declared.has(l.name))
      .map((l) => l.name)
      .sort(),
    badLive: live.filter(
      (l) => !!l.forward || l.add.concat(l.rem).some((x) => FORBIDDEN_SYSTEM.indexOf(x) >= 0),
    ),
  };
}

export function planLine(p: Plan): string {
  return (
    "Plan: " +
    p.create.length +
    " to create, " +
    p.del.length +
    " to delete, " +
    p.keep.length +
    " unchanged, " +
    p.unmanaged.length +
    " unmanaged live, " +
    p.missingLabels.length +
    " labels to create"
  );
}

export function describe(x: {
  criteria: { [k: string]: any };
  add: string[];
  rem: string[];
}): string {
  const c = Object.keys(x.criteria)
    .map((k) => k + "=" + pyStr(x.criteria[k]))
    .join("; ");
  const acts = uniqSorted(x.add)
    .map((a) => "+" + a)
    .concat(uniqSorted(x.rem).map((r) => "-" + r));
  return c + "\n      actions: " + acts.join(" ");
}

/** identical to the former `gmail_sync.py plan` text (verbose) / `--brief` */
export function planText(p: Plan, verbose: boolean): string {
  const out = [planLine(p)];
  for (const n of p.missingLabels) out.push("  + label " + n);
  for (const d of p.create)
    out.push("  + filter [" + d.name + "]" + (verbose ? "\n      " + describe(d) : ""));
  for (const l of p.del) out.push("  - filter " + l.id + (verbose ? "\n      " + describe(l) : ""));
  for (const l of p.unmanaged)
    out.push(
      "  ? unmanaged " +
        l.id +
        " (kept; add to rules.yaml or run with --prune)\n      " +
        describe(l),
    );
  for (const l of p.badLive)
    out.push("  ! live filter " + l.id + " uses forward/TRASH/SPAM: " + describe(l));
  if (p.undeclaredLabels.length)
    out.push(
      "  i live user labels not in rules.yaml (never touched): " + p.undeclaredLabels.join(", "),
    );
  return out.join("\n");
}

// ---------------------------------------------------------------- compact log format (GAS drift log, ds plan)
export function actsShort(add: string[], rem: string[]): string {
  const parts = add.filter(isUserLabel);
  if (rem.indexOf("INBOX") >= 0) parts.push("archive");
  if (rem.indexOf("UNREAD") >= 0) parts.push("read");
  for (const a of add) {
    if (a === "CATEGORY_PROMOTIONS") parts.push("promo");
    else if (a.indexOf("CATEGORY_") === 0) parts.push(a.slice(9).toLowerCase());
    else if (a === "STARRED") parts.push("star");
    else if (a === "IMPORTANT") parts.push("important");
    else if (!isUserLabel(a)) parts.push("+" + a);
  }
  for (const r of rem) {
    if (r === "IMPORTANT") parts.push("not-important");
    else if (r !== "INBOX" && r !== "UNREAD") parts.push("-" + r);
  }
  return parts.join(", ") || "(none)";
}

export function guardOut(v: any, guard: string): string {
  const s = String(v);
  return guard ? s.split(guard).join("[guard]") : s;
}

function critShort(crit: { [k: string]: any }, guard: string, max?: number): string {
  const mx = max || 60;
  const keys = Object.keys(crit).filter((k) => k !== "negatedQuery");
  const k = keys.length ? keys[0] : Object.keys(crit)[0];
  let v = guardOut(crit[k], guard);
  if (v.length > mx) v = v.slice(0, mx - 1) + "…";
  const more = Object.keys(crit).length - 1;
  return k + ":" + v + (more > 0 ? " (+" + more + ")" : "");
}

export function planLog(
  p: Plan,
  rules: Pick<Compiled, "filters" | "guard">,
  verbose: boolean,
): string {
  const guard = rules.guard || "";
  const byCrit: { [k: string]: string } = {};
  for (const d of rules.filters) byCrit[pyJson(d.criteria)] = d.name;
  const full = (x: { criteria: { [k: string]: any } }) =>
    Object.keys(x.criteria)
      .map((k) => {
        const v = x.criteria[k];
        return "      " + k + ": " + (v === true ? "true" : guardOut(v, guard));
      })
      .join("\n");
  const out = [
    "filters: +" +
      p.create.length +
      " -" +
      p.del.length +
      " =" +
      p.keep.length +
      " ?" +
      p.unmanaged.length +
      " labels+" +
      p.missingLabels.length,
  ];
  for (const n of p.missingLabels) out.push("  + label " + n);
  for (const d of p.create) {
    out.push("  + " + d.name + " → " + actsShort(d.add, d.rem));
    if (verbose) out.push(full(d));
  }
  for (const l of p.del) {
    const nc: { [k: string]: any } = {};
    for (const k of Object.keys(l.criteria)) {
      const v = l.criteria[k];
      if (v !== "" && v !== false && v !== null) nc[k] = typeof v === "boolean" ? v : norm(v);
    }
    const repl = byCrit[pyJson(nc)];
    out.push(
      "  - " +
        String(l.id).slice(-6) +
        " " +
        (repl ? "(same criteria as " + repl + ") " : critShort(l.criteria, guard) + " ") +
        "→ " +
        actsShort(l.add, l.rem),
    );
    if (verbose) out.push(full(l));
  }
  for (const l of p.unmanaged)
    out.push(
      "  ? unmanaged " +
        l.id +
        " " +
        critShort(l.criteria, guard) +
        " → " +
        actsShort(l.add, l.rem) +
        " (kept)",
    );
  for (const l of p.badLive) out.push("  ! live filter " + l.id + " uses forward/TRASH/SPAM");
  if (p.undeclaredLabels.length)
    out.push("  i labels not in rules.yaml (never touched): " + p.undeclaredLabels.join(", "));
  if (verbose && guard) out.push("  [guard] = " + guard);
  return out.join("\n");
}

/** `gmctl ds render`: every desired filter with its criteria and actions. */
export function renderText(desired: Desired[]): string {
  return desired.map((d) => "[" + d.name + "]\n      " + describe(d) + "\n").join("");
}
