// Pure helpers shared by the Bun CLI and the Apps Script bundle.
// No Node/Bun/GAS APIs here. Keep it ES2019 (no ?. or ??): the GAS bundle is checked for that.

export function norm(s: unknown): string {
  return pyStr(s).replace(/\s+/g, " ").trim();
}

/** Python str() for YAML scalars. */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (Array.isArray(v)) return "[" + v.map(pyRepr).join(", ") + "]";
  return String(v);
}

function pyRepr(v: unknown): string {
  return typeof v === "string"
    ? "'" + v.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'"
    : pyStr(v);
}

/** json.dumps(v, sort_keys=True, ensure_ascii=False), default separators. */
export function pyJson(v: any): string {
  if (v === null || v === undefined) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(pyJson).join(", ") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ": " + pyJson(v[k])).join(", ") + "}";
}

export function uniqSorted(a: Iterable<string> | undefined | null): string[] {
  const out = Array.from(new Set(a || []));
  return out.sort(); // UTF-16 order == Python code point order for BMP characters
}

export const SYSTEM_LABELS = [
  "INBOX",
  "UNREAD",
  "STARRED",
  "IMPORTANT",
  "TRASH",
  "SPAM",
  "SENT",
  "DRAFT",
];
export const FORBIDDEN_SYSTEM = ["TRASH", "SPAM"];

export function isUserLabel(name: string): boolean {
  return SYSTEM_LABELS.indexOf(name) < 0 && name.indexOf("CATEGORY_") !== 0;
}

export function userLabels(add: Iterable<string>): string[] {
  return uniqSorted(Array.from(add).filter(isUserLabel));
}

export function has(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

/** Python-style "\\w" (unicode) character class body, for building regexes with the u flag. */
export const W = "\\p{L}\\p{N}_";
