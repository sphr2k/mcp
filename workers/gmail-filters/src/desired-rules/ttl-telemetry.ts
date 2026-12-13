import { RequestError } from "./rules";

export const ttlMetric = "gmail_desired_rules_ttl_v1";

export function withTtlTelemetry(code: string): string {
  if (code.includes(ttlMetric) || !code.includes("Gmail.Users.Messages.trash")) return code;

  // Upgrade the known gmctl runtime in place. Keep its scan, safety checks,
  // trigger and mutation calls intact. Leave unrecognized builds untouched.
  const candidate = /^(\s*)candidates\[id\] = \{ days: pre,/m;
  const trashed = /^(\s*)res\.trashed\+\+;/m;
  const summary = /^(\s*)out\.ttl = \(t\.dryRun/m;
  if (!candidate.test(code) || !trashed.test(code) || !summary.test(code)) return code;
  return code
    .replace(candidate, (line, indent) =>
      [
        'const applicable = RULES.ttlRules.filter((rule) => rule.ttl === "TTL/" + pre + "d" &&',
        "  (!rule.label || ids.some((id) => nameById[id] === rule.label)));",
        'candidates[id] = { ttlRule: applicable.length === 1 ? applicable[0].name : "_unattributed", days: pre,',
      ]
        .map((text) => indent + text)
        .join("\n"),
    )
    .replace(
      trashed,
      (line, indent) =>
        line +
        "\n" +
        [
          "if (!res.trashedByRule) res.trashedByRule = Object.create(null);",
          "const ttlRule = candidates[id].ttlRule;",
          "res.trashedByRule[ttlRule] = (res.trashedByRule[ttlRule] || 0) + 1;",
        ]
          .map((text) => indent + text)
          .join("\n"),
    )
    .replace(
      summary,
      (line, indent) =>
        indent +
        "console.log({ message: " +
        JSON.stringify(ttlMetric) +
        ", revision: RULES.source.yaml_sha256, " +
        "dryRun: t.dryRun, due: t.due, skipped: t.skipped, trashed: t.trashed, partial: Boolean(t.partial), " +
        "aborted: Boolean(t.aborted), trashedByRule: t.trashedByRule || {} });\n" +
        line,
    );
}

export function requireTtlTelemetry(code: string) {
  const updated = withTtlTelemetry(code);
  if (!updated.includes(ttlMetric)) {
    throw new RequestError(422, "This Apps Script build does not support TTL telemetry.");
  }
  return updated;
}
