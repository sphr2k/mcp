// rules.yaml -> desired Gmail filters. Single implementation (CLI + GAS bundle).
// Semantics are byte-identical to the former gmail_sync.py (pinned by test/fixtures/parity-golden.json).
import {
  norm,
  pyStr,
  pyJson,
  uniqSorted,
  isUserLabel,
  userLabels,
  SYSTEM_LABELS,
  FORBIDDEN_SYSTEM,
  has,
  W,
} from "./util.ts";

export const CRIT_KEYS = [
  "from",
  "to",
  "subject",
  "query",
  "negatedQuery",
  "hasAttachment",
  "excludeChats",
  "size",
  "sizeComparison",
];
export const TTL_VALUES = ["7d", "30d", "90d"];
export const FORBIDDEN_KEYS = ["forward", "trash", "delete", "spam", "markSpam", "neverSpam"];
export const RULE_KEYS = CRIT_KEYS.concat([
  "name",
  "purpose",
  "labels",
  "archive",
  "markRead",
  "promotions",
  "ttl",
  "star",
  "important",
  "allow_protected_ttl",
  "ttl_guard",
  "risk",
  "primary",
]);
export const RISK_VALUES = ["low", "mid", "high"]; // eval metadata only: never part of criteria/actions/fingerprint

export type Rule = { [k: string]: any };
export interface State {
  settings: { [k: string]: any };
  defs: { [k: string]: any };
  labels: { name: string; [k: string]: any }[];
  rules: Rule[];
}
export type Criteria = { [k: string]: string | boolean | number };
export interface Desired {
  name: string;
  rule: string;
  criteria: Criteria;
  add: string[];
  rem: string[];
  fp: string;
}

export class DefError extends Error {}

export function normalizeState(raw: any): State {
  const st: any = raw && typeof raw === "object" ? raw : {};
  if (!st.settings) st.settings = {};
  if (!st.defs) st.defs = {};
  if (!st.labels) st.labels = [];
  if (!st.rules) st.rules = [];
  return st as State;
}

function renderDef(v: any): string {
  return Array.isArray(v) ? v.map(pyStr).join(" OR ") : pyStr(v);
}

export function expand(value: any, defs: { [k: string]: any }): any {
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) value = "(" + value.map(pyStr).join(" OR ") + ")";
  let s = pyStr(value);
  for (let i = 0; i < 5; i++) {
    const next = s.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, k) => {
      if (!has(defs, k)) throw new DefError("'unknown def {{" + k + "}}'"); // == str(KeyError(...)) in Python
      return renderDef(defs[k]);
    });
    if (next === s) break;
    s = next;
  }
  return norm(s);
}

export function ruleCriteria(rule: Rule, st: State): Criteria {
  const c: Criteria = {};
  for (const k of CRIT_KEYS) {
    if (has(rule, k) && rule[k] !== null && rule[k] !== undefined && rule[k] !== "")
      c[k] = expand(rule[k], st.defs);
  }
  const tg = has(rule, "ttl_guard") ? rule.ttl_guard : true;
  if (rule.ttl && tg && st.settings.ttl_guard) {
    const g = "(" + expand(st.settings.ttl_guard, st.defs) + ")";
    c.negatedQuery = c.negatedQuery ? norm("(" + c.negatedQuery + ") OR " + g) : g;
  }
  return c;
}

export function ruleActions(rule: Rule): { add: string[]; rem: string[] } {
  const add: string[] = (rule.labels || []).slice(),
    rem: string[] = [];
  if (rule.ttl) add.push("TTL/" + rule.ttl);
  if (rule.promotions) add.push("CATEGORY_PROMOTIONS");
  if (rule.primary) add.push("CATEGORY_PERSONAL"); // Primary tab ('Allgemein'); filters can only ADD a category
  if (rule.star) add.push("STARRED");
  if (rule.important === true) add.push("IMPORTANT");
  if (rule.important === false) rem.push("IMPORTANT");
  if (rule.archive) rem.push("INBOX");
  if (rule.markRead) rem.push("UNREAD");
  return { add: uniqSorted(add.map(String)), rem: uniqSorted(rem) };
}

export function fingerprint(
  criteria: { [k: string]: any },
  add: Iterable<string>,
  rem: Iterable<string>,
): string {
  const c: { [k: string]: any } = {};
  for (const k of Object.keys(criteria || {})) {
    const v = criteria[k];
    if (v === null || v === undefined || v === "" || v === false || v === 0) continue; // Python: v in (None, "", False)
    c[k] = typeof v === "boolean" ? v : norm(v);
  }
  return pyJson({ c: c, add: uniqSorted(add), rem: uniqSorted(rem) });
}

/** One rule -> one filter; sorting label + ttl -> <name> and <name>#ttl (Gmail: max ONE user label per filter). */
export function desiredFilters(st: State): Desired[] {
  const out: Desired[] = [];
  for (const r of st.rules) {
    const crit = ruleCriteria(r, st);
    const a = ruleActions(r);
    const ttlLabel = r.ttl ? "TTL/" + r.ttl : null;
    if (ttlLabel && userLabels(a.add).length > 1) {
      const addMain = a.add.filter((x) => x !== ttlLabel);
      out.push({
        name: r.name,
        rule: r.name,
        criteria: crit,
        add: addMain,
        rem: a.rem,
        fp: fingerprint(crit, addMain, a.rem),
      });
      out.push({
        name: r.name + "#ttl",
        rule: r.name,
        criteria: crit,
        add: [ttlLabel],
        rem: [],
        fp: fingerprint(crit, [ttlLabel], []),
      });
    } else {
      out.push({
        name: r.name,
        rule: r.name,
        criteria: crit,
        add: a.add,
        rem: a.rem,
        fp: fingerprint(crit, a.add, a.rem),
      });
    }
  }
  return out;
}

function pyList(a: string[]): string {
  return "[" + a.map((x) => "'" + x + "'").join(", ") + "]";
}

function pyReprScalar(v: any): string {
  if (v === undefined || v === null) return "None";
  if (typeof v === "string") return "'" + v + "'";
  return pyStr(v);
}

export function lint(st: State): { errs: string[]; warns: string[] } {
  const errs: string[] = [],
    warns: string[] = [];
  const s = st.settings;
  const maxc = has(s, "max_criteria_chars") ? s.max_criteria_chars : 1600;
  const warnc = has(s, "warn_criteria_chars") ? s.warn_criteria_chars : 1500;
  const prot: string[] = s.protected_labels || [];
  const declared = new Set(st.labels.map((l) => l.name));
  const names = new Set<string>();
  const fps: { [fp: string]: string } = {};
  st.rules.forEach((r, i) => {
    const n = r.name ? String(r.name) : "<rule #" + (i + 1) + ">";
    if (!r.name) errs.push(n + ": missing name");
    else if (!/^[a-z0-9][a-z0-9-]*$/.test(n)) errs.push(n + ": name must be lowercase kebab-case");
    if (names.has(n)) errs.push(n + ": duplicate name");
    names.add(n);
    for (const k of Object.keys(r))
      if (RULE_KEYS.indexOf(k) < 0) errs.push(n + ": unsupported/forbidden key '" + k + "'");
    if (!norm(has(r, "purpose") ? r.purpose : "")) errs.push(n + ": missing purpose");
    const risk = r.risk;
    if (RISK_VALUES.indexOf(risk) < 0)
      errs.push(n + ": risk must be one of low|mid|high (got " + pyReprScalar(risk) + ")");
    else if (risk === "low" && (r.ttl || r.archive))
      errs.push(
        n + ": risk low not allowed for a rule that archives or has a ttl (use mid or high)",
      );
    let crit: Criteria;
    try {
      crit = ruleCriteria(r, st);
    } catch (e: any) {
      if (e instanceof DefError) {
        errs.push(n + ": " + e.message);
        return;
      }
      throw e;
    }
    if (!Object.keys(crit).length) errs.push(n + ": no criteria");
    const a = ruleActions(r);
    if (!a.add.length && !a.rem.length) errs.push(n + ": no action");
    if (a.add.concat(a.rem).some((x) => FORBIDDEN_SYSTEM.indexOf(x) >= 0))
      errs.push(n + ": forbidden TRASH/SPAM action");
    const ul: string[] = (r.labels || []).map(String);
    for (const l of ul) {
      if (SYSTEM_LABELS.indexOf(l) >= 0)
        errs.push(
          n + ": system label '" + l + "' in labels (use archive/markRead/promotions flags)",
        );
      else if (!declared.has(l))
        errs.push(n + ": label '" + l + "' not declared in labels section");
      if (l.indexOf("TTL/") === 0)
        errs.push(n + ": use 'ttl:' instead of labelling TTL/* directly");
    }
    if (ul.length > 1)
      errs.push(
        n + ": more than one sorting label " + pyList(ul) + " (one responsibility per rule)",
      );
    const ttl = r.ttl;
    if (ttl) {
      if (TTL_VALUES.indexOf(ttl) < 0)
        errs.push(n + ": ttl must be one of " + pyList(TTL_VALUES.slice().sort()));
      else if (!declared.has("TTL/" + ttl)) errs.push(n + ": label TTL/" + ttl + " not declared");
      const hit = uniqSorted(prot.filter((p) => ul.indexOf(p) >= 0));
      if (hit.length && !r.allow_protected_ttl)
        errs.push(
          n + ": ttl on protected label " + pyList(hit) + " needs allow_protected_ttl: true",
        );
      if (Object.keys(crit).some((k) => pyStr(crit[k]).toLowerCase().indexOf("category:") >= 0))
        errs.push(n + ": ttl rule must not use category: as criterion");
      if (r.ttl_guard === false) warns.push(n + ": ttl_guard disabled");
    }
    if (has(r, "primary") && r.primary !== true)
      errs.push(n + ": primary must be true (or omitted)");
    if (r.primary && r.promotions) errs.push(n + ": primary and promotions are mutually exclusive");
    if (r.primary && r.archive)
      errs.push(
        n + ": primary only makes sense for mail that stays in the inbox (not with archive)",
      );
    if (r.promotions && ul.length) warns.push(n + ": promotions + sorting label in one rule");
    let total = 0;
    for (const k of Object.keys(crit)) total += Array.from(pyStr(crit[k])).length;
    if (total > maxc)
      errs.push(n + ": criteria " + total + " chars > max " + maxc + " (split the rule)");
    else if (total > warnc) warns.push(n + ": criteria " + total + " chars > " + warnc);
    const fp = fingerprint(crit, a.add, a.rem);
    if (has(fps, fp)) errs.push(n + ": identical to rule " + fps[fp]);
    fps[fp] = n;
  });
  // heuristic: TTL rule senders that are also caught by a protected-label rule (and not excluded there)
  const critOf = (r: Rule): Criteria => {
    try {
      return ruleCriteria(r, st);
    } catch {
      return {};
    }
  };
  const senders = (r: Rule): string[] => {
    const v = pyStr(critOf(r).from || "");
    const m = v.match(new RegExp("[" + W + ".+-]+(?:@[" + W + ".-]+)?", "gu")) || [];
    return m.filter((t) => t.indexOf(".") >= 0 && t.toUpperCase() !== "OR");
  };
  const protRules = st.rules.filter((r) =>
    (r.labels || []).some((l: string) => prot.indexOf(l) >= 0),
  );
  for (const r of st.rules) {
    if (!r.ttl || r.allow_protected_ttl) continue;
    for (const snd of senders(r)) {
      const parts = snd.split("@"),
        dom = parts[parts.length - 1];
      for (const pr of protRules) {
        const neg = pyStr(critOf(pr).negatedQuery || "");
        for (const ps of senders(pr)) {
          const hit = ps === snd || (ps.indexOf("@") < 0 && (dom === ps || dom.endsWith("." + ps)));
          if (hit && neg.indexOf(snd) < 0) {
            warns.push(
              r.name +
                ": sender " +
                snd +
                " also matches protected rule " +
                pr.name +
                " (" +
                ps +
                "); " +
                "those mails keep their protected label and are never trashed",
            );
          }
        }
      }
    }
  }
  try {
    for (const d of desiredFilters(st)) {
      const u = userLabels(d.add);
      if (u.length > 1)
        errs.push(d.name + ": renders " + pyList(u) + " - Gmail allows 1 user label per filter");
    }
  } catch (e: any) {
    if (e instanceof DefError) errs.push("render: " + e.message);
    else throw e;
  }
  for (const l of st.labels)
    if (FORBIDDEN_SYSTEM.indexOf(String(l.name).toUpperCase()) >= 0)
      errs.push("label " + l.name + ": reserved");
  return { errs, warns };
}

// ---------------------------------------------------------------- compiled rules (embedded into the GAS bundle)
export interface TtlRule {
  name: string;
  ttl: string;
  label: string | null;
  archive: boolean;
}
export interface Compiled {
  source: { commit: string; rules: number; filters: number; yaml_sha256: string; built: string };
  labels: string[];
  filters: Desired[];
  managed_sha256: string[];
  ttl: {
    labels: { [name: string]: number };
    protected_labels: string[];
    guard_query: string;
    conflict_labels: string[];
  };
  ttlRules: TtlRule[];
  guard: string;
  rules: Rule[];
}

/** labels that block a TTL deletion: protected labels + user labels whose rules ALL lack a ttl
 *  (mixed labels such as Dev/Notices are not conflicts; their no-ttl rules never set a TTL label anyway) */
export function ttlConflictLabels(rules: Rule[], protectedL: string[]): string[] {
  const ttlOf: { [l: string]: boolean } = {};
  for (const r of rules)
    for (const l of r.labels || []) if (isUserLabel(l)) ttlOf[l] = ttlOf[l] || !!r.ttl;
  return uniqSorted(protectedL.concat(Object.keys(ttlOf).filter((l) => !ttlOf[l])));
}

export function compile(
  st: State,
  opts: { commit: string; yamlSha: string; managedSha: string[]; built: string },
): Compiled {
  const filters = desiredFilters(st);
  for (const d of filters) {
    if (userLabels(d.add).length > 1) throw new Error(d.name + ": more than one user label");
    if (d.add.concat(d.rem).some((x) => FORBIDDEN_SYSTEM.indexOf(x) >= 0))
      throw new Error(d.name + ": forbidden action");
  }
  if (!filters.length) throw new Error("desired filter set is empty - refusing to build");
  const ttl: { [k: string]: number } = {};
  for (const r of st.rules) {
    const m = r.ttl ? /^(\d+)d/.exec(String(r.ttl)) : null;
    if (m) ttl["TTL/" + r.ttl] = parseInt(m[1], 10);
  }
  const ttlSorted: { [k: string]: number } = {};
  Object.keys(ttl)
    .sort((a, b) => ttl[a] - ttl[b])
    .forEach((k) => {
      ttlSorted[k] = ttl[k];
    });
  const guard = st.settings.ttl_guard ? expand(st.settings.ttl_guard, st.defs) : "";
  return {
    source: {
      commit: opts.commit,
      rules: st.rules.length,
      filters: filters.length,
      yaml_sha256: opts.yamlSha,
      built: opts.built,
    },
    labels: st.labels.map((l) => l.name),
    filters,
    managed_sha256: uniqSorted(opts.managedSha),
    ttl: {
      labels: ttlSorted,
      protected_labels: st.settings.protected_labels || [],
      guard_query: guard,
      conflict_labels: ttlConflictLabels(st.rules, st.settings.protected_labels || []),
    },
    ttlRules: st.rules
      .filter((r) => r.ttl)
      .map((r) => ({
        name: r.name,
        ttl: "TTL/" + r.ttl,
        label: (r.labels || [])[0] || null,
        archive: !!r.archive,
      })),
    guard,
    rules: st.rules,
  };
}

export { isUserLabel };
