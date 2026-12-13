import { createHash } from "node:crypto";
import { isSeq, parseDocument } from "yaml";
import { CRIT_KEYS, lint, normalizeState, type Rule, type State } from "./core/rules";
import { pyJson } from "./core/util";

export const sha = (text: string) => createHash("sha256").update(text).digest("hex");
export const maxYamlBytes = 128_000;

export class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function document(text: string) {
  const doc = parseDocument(text);
  if (doc.errors.length || !isSeq(doc.get("rules", true))) {
    throw new RequestError(422, "Expected a valid YAML document with a rules sequence.");
  }
  return doc;
}

export function readRules(text: string) {
  let raw: unknown;
  try {
    raw = document(text).toJS();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(422, "Could not read rules.yaml.");
  }
  if (
    !record(raw) ||
    !Array.isArray(raw.rules) ||
    (raw.settings != null && !record(raw.settings)) ||
    (raw.defs != null && !record(raw.defs)) ||
    (raw.labels != null &&
      (!Array.isArray(raw.labels) ||
        raw.labels.some((label) => !record(label) || typeof label.name !== "string")))
  ) {
    throw new RequestError(422, "Invalid rules.yaml settings, definitions, labels or rules.");
  }
  const invalid = raw.rules.flatMap((rule, index) => {
    const name = record(rule) && typeof rule.name === "string" ? rule.name : "rule #" + (index + 1);
    if (!record(rule)) return [name + ": expected a mapping"];
    if (
      rule.labels != null &&
      (!Array.isArray(rule.labels) || rule.labels.some((label) => typeof label !== "string"))
    ) {
      return [name + ": labels must be a sequence of names"];
    }
    if (rule.ttl_guard !== undefined && typeof rule.ttl_guard !== "boolean") {
      return [name + ": ttl_guard must be a boolean"];
    }
    return [];
  });
  if (invalid.length) throw new RequestError(422, invalid.join("\n"));
  const st = normalizeState(raw);
  let result: ReturnType<typeof lint>;
  try {
    result = lint(st);
  } catch {
    throw new RequestError(422, "Invalid rule fields.");
  }
  if (result.errs.length) throw new RequestError(422, result.errs.join("\n"));
  return { st, warnings: result.warns };
}

function compareRules(before: State, after: State, includeCriteria: boolean) {
  const old = new Map(before.rules.map((rule) => [rule.name, rule]));
  const next = new Map(after.rules.map((rule) => [rule.name, rule]));
  const removed = [...old.keys()].filter((name) => !next.has(name));
  const added = [...next.keys()].filter((name) => !old.has(name));
  const changed = [...next].flatMap(([name, rule]) => {
    const previous = old.get(name);
    if (!previous) return [];
    const fields = Object.fromEntries(
      [...new Set([...Object.keys(previous), ...Object.keys(rule)])]
        .sort()
        .filter((field) => pyJson(previous[field]) !== pyJson(rule[field]))
        .map((field) => [
          field,
          !includeCriteria && CRIT_KEYS.includes(field)
            ? { changed: true }
            : { before: previous[field] ?? null, after: rule[field] ?? null },
        ]),
    );
    return Object.keys(fields).length ? [{ name, fields }] : [];
  });
  return {
    added,
    removed,
    changed,
    rule_order_changed:
      pyJson([...old.keys()].filter((name) => next.has(name))) !==
      pyJson([...next.keys()].filter((name) => old.has(name))),
    document_fields_changed: (["settings", "defs", "labels"] as const).filter(
      (section) => pyJson(before[section]) !== pyJson(after[section]),
    ),
  };
}

export function editRules(text: string, input: unknown) {
  if (!record(input)) throw new RequestError(400, "Invalid rule change.");
  const includeCriteria = input.include_criteria === true;
  if (input.include_criteria !== undefined && typeof input.include_criteria !== "boolean") {
    throw new RequestError(400, "include_criteria must be a boolean.");
  }
  if (input.action === "replace_all") {
    if (
      Object.keys(input).some((key) => !["action", "yaml", "include_criteria"].includes(key)) ||
      typeof input.yaml !== "string" ||
      new TextEncoder().encode(input.yaml).length > maxYamlBytes
    ) {
      throw new RequestError(
        400,
        "replace_all requires a complete rules.yaml of at most 128000 bytes.",
      );
    }
    const { st, warnings } = readRules(input.yaml);
    return {
      yaml: input.yaml,
      diff: compareRules(readRules(text).st, st, includeCriteria),
      st,
      warnings,
    };
  }
  if (
    Object.keys(input).some(
      (key) => !["action", "name", "after", "rule", "include_criteria"].includes(key),
    )
  ) {
    throw new RequestError(400, "Invalid rule change.");
  }
  const { action, name, after, rule } = input;
  const validName = (value: unknown) =>
    typeof value === "string" && value.trim() !== "" && value.length <= 200;
  const doc = document(text);
  const old = doc.toJS();
  const rules = doc.get("rules", true);
  if (!isSeq(rules)) throw new RequestError(422, "Expected rules sequence.");
  const originals: Rule[] = old.rules;
  let before: Rule | null = null;
  let replacement: Rule | null = null;
  const expected = [...originals];
  if (
    action === "add" &&
    name === undefined &&
    record(rule) &&
    validName(rule.name) &&
    (after === undefined || validName(after))
  ) {
    if (originals.some((entry) => entry.name === rule.name)) {
      throw new RequestError(409, "That rule already exists.");
    }
    const position =
      after === undefined
        ? originals.length
        : originals.findIndex((entry) => entry.name === after) + 1;
    if (after !== undefined && position === 0)
      throw new RequestError(404, "Insertion rule not found.");
    replacement = rule;
    rules.items.splice(position, 0, doc.createNode(replacement));
    expected.splice(position, 0, replacement);
  } else if (
    (action === "update" || action === "remove") &&
    validName(name) &&
    after === undefined
  ) {
    const index = originals.findIndex((entry) => entry.name === name);
    if (index < 0) throw new RequestError(404, "Rule not found.");
    before = originals[index];
    if (action === "remove" && rule === undefined) {
      rules.delete(index);
      expected.splice(index, 1);
    } else if (
      action === "update" &&
      record(rule) &&
      (rule.name === undefined || rule.name === name)
    ) {
      replacement = { ...rule, name };
      rules.set(index, doc.createNode(replacement));
      expected[index] = replacement;
    } else {
      throw new RequestError(400, "Update requires a complete rule with the same name.");
    }
  } else {
    throw new RequestError(
      400,
      "Use add, update, remove or replace_all with the corresponding rule fields.",
    );
  }
  const yaml = doc.toString();
  if (pyJson(document(yaml).toJS()) !== pyJson({ ...old, rules: expected })) {
    throw new RequestError(422, "The edit changed content outside the requested rule.");
  }
  return { yaml, diff: { before, after: replacement }, ...readRules(yaml) };
}
