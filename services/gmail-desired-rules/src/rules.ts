import { createHash } from "node:crypto";
import { isSeq, parseDocument } from "yaml";
import { lint, normalizeState, type Rule } from "./core/rules.ts";
import { pyJson } from "./core/util.ts";

export const sha = (text: string) => createHash("sha256").update(text).digest("hex");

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
  const st = normalizeState(document(text).toJS());
  let result: ReturnType<typeof lint>;
  try {
    result = lint(st);
  } catch {
    throw new RequestError(422, "Invalid rule fields.");
  }
  if (result.errs.length) throw new RequestError(422, result.errs.join("\n"));
  return { st, warnings: result.warns };
}

export function editRules(text: string, input: unknown) {
  if (
    !record(input) ||
    Object.keys(input).some((key) => !["action", "name", "after", "rule"].includes(key))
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
    throw new RequestError(400, "Use add, update or remove with the corresponding rule fields.");
  }
  const yaml = doc.toString();
  if (pyJson(document(yaml).toJS()) !== pyJson({ ...old, rules: expected })) {
    throw new RequestError(422, "The edit changed content outside the requested rule.");
  }
  return { yaml, diff: { before, after: replacement }, ...readRules(yaml) };
}
