import { expect, test } from "bun:test";
import { compile } from "./core/rules";
import type { GFilter } from "./core/plan";
import { previews, previewTokens } from "./preview";
import { projectFiles, readProject, type ScriptFile } from "./project";
import { readRules, sha } from "./rules";
import { desiredRules } from "./service";
import type { Google, Mailbox } from "./google";
import { dispatchDesired, desiredRulesOrigin } from "./dispatch";

const yaml = `# Preserved exactly.
settings:
  ttl_guard: from:protected@example.test
labels:
- name: Updates
- name: Other Updates
- name: TTL/7d
rules:
- name: newsletters
  purpose: Newsletter routing
  risk: mid
  from: updates@example.test
  labels: [Updates]
  ttl: 7d
  archive: true
`;
const built = "2026-12-13T04:00:00Z";
const secret = "a".repeat(32);
const owner = "owner@example.test";
const otherFile: ScriptFile = { name: "Other", type: "SERVER_JS", source: "// unrelated" };

function fixture() {
  const { st } = readRules(yaml);
  const compiled = compile(st, { commit: "343d7fd", built, yamlSha: sha(yaml), managedSha: [] });
  const scriptCode = [
    "var CONFIG = {",
    '  "DRY_RUN": true,',
    '  "SYNC_MODE": "PLAN"',
    "};",
    "var BUILD = " + JSON.stringify({ commit: "343d7fd", backup: {} }) + ";",
    "var RULES = " + JSON.stringify(compiled) + ";",
    "function daily() { return CONFIG.DRY_RUN; }",
  ].join("\n");
  const old: ScriptFile[] = [
    { name: "Code", type: "SERVER_JS", source: scriptCode },
    { name: "appsscript", type: "JSON", source: "{}" },
    { name: "Backup_1", type: "HTML", source: "<!-- old git archive -->" },
    otherFile,
  ];
  let script = projectFiles(old, yaml, built, true);
  let refuseScript = false;
  const writes: string[] = [];
  const mailbox: Mailbox = {
    labels: [
      { id: "Label_1", name: "Updates" },
      { id: "Label_2", name: "Other Updates" },
      { id: "Label_3", name: "TTL/7d" },
    ],
    filters: [
      {
        id: "outside",
        criteria: { from: "outside@example.test" },
        action: { addLabelIds: ["STARRED"] },
      },
    ],
  };
  const google: Google = {
    async readScript() {
      return structuredClone(script);
    },
    async readMailbox() {
      return structuredClone(mailbox);
    },
    async writeScript(files) {
      writes.push("script");
      if (refuseScript) throw new Error("temporary Apps Script outage");
      script = structuredClone(files);
    },
    async createLabel(name) {
      throw new Error("Unexpected label " + name);
    },
    async createFilter(filter: Omit<GFilter, "id">) {
      writes.push("create");
      mailbox.filters.push({ ...filter, id: "new-" + writes.length });
    },
    async deleteFilter(id) {
      writes.push("delete:" + id);
      mailbox.filters = mailbox.filters.filter((filter) => filter.id !== id);
    },
  };
  const tokens = previews(secret, "fixture-script", owner);
  return {
    service: desiredRules(google, tokens),
    old,
    script: () => script,
    mailbox,
    writes,
    setRefuseScript: (refuse: boolean) => {
      refuseScript = refuse;
    },
  };
}

const add = {
  action: "add",
  rule: {
    name: "other-newsletters",
    purpose: "Second routing label",
    risk: "mid",
    from: "updates@example.test",
    labels: ["Other Updates"],
    ttl: "7d",
    archive: true,
  },
};

test("migration verifies the original YAML, removes the Git snapshot and preserves the daily runtime", () => {
  const f = fixture();
  expect(
    f
      .script()
      .map(({ name }) => name)
      .sort(),
  ).toEqual(["Code", "Other", "RulesYaml", "appsscript"]);
  const project = readProject(f.script());
  expect(project.yaml).toBe(yaml);
  expect(project.code).toContain("function daily() { return CONFIG.DRY_RUN; }");
  expect(project.code).toContain('"DRY_RUN": true');
  expect(f.script()).toContainEqual(otherFile);
  expect(() => projectFiles(f.old, yaml + "\n", built, true)).toThrow("does not match");
});

test("preview deduplicates shared TTL filters and a partial publication resumes without repeating Gmail writes", async () => {
  const f = fixture();
  const preview = await f.service.preview(add);
  expect(preview.gmail_plan.create.filter(({ add }) => add.includes("TTL/7d"))).toHaveLength(1);
  expect(f.writes).toEqual([]);

  f.setRefuseScript(true);
  const input = { preview_id: preview.preview_id };
  const partial = await f.service.publish(input);
  expect(partial).toMatchObject({
    publication: "incomplete",
    gmail_revision: preview.revision,
    failed_target: "apps_script",
  });
  expect(f.writes).toEqual(["create", "create", "create", "script"]);
  expect(readProject(f.script()).yaml).toBe(yaml);
  expect(f.mailbox.filters.some(({ id }) => id === "outside")).toBe(true);

  f.setRefuseScript(false);
  const completed = await f.service.publish(input);
  expect(completed).toMatchObject({
    publication: "verified",
    gmail_revision: preview.revision,
    apps_script_revision: preview.revision,
  });
  expect(readProject(f.script()).yaml).toContain("other-newsletters");
  expect(f.writes).toEqual(["create", "create", "create", "script", "script"]);
  expect(await f.service.publish(input)).toEqual(completed);
});

test("an already verified publication binds later deletions to the reviewed Gmail filters", async () => {
  const f = fixture();
  const initial = await f.service.preview(add);
  await f.service.publish({ preview_id: initial.preview_id });
  const remove = await f.service.preview({
    action: "remove",
    name: "other-newsletters",
    include_criteria: true,
  });
  expect(remove.gmail_plan.remove).toHaveLength(1);
  const newLabelFilter = remove.gmail_plan.remove[0];
  f.mailbox.filters.push({
    id: "out-of-band",
    criteria: newLabelFilter.criteria,
    action: { addLabelIds: ["Label_2"], removeLabelIds: ["INBOX"] },
  });
  await expect(f.service.publish({ preview_id: remove.preview_id })).rejects.toThrow(
    "beyond the reviewed plan",
  );
});

test("the configured OAuth owner is required even with a Google token", async () => {
  const denied = await dispatchDesired(
    async () => {
      throw new Error("Unauthorized requests must never call Google.");
    },
    {
      GMAIL_RULES_OWNER: owner,
      GMAIL_RULES_SCRIPT_ID: "fixture-script",
      GMAIL_RULES_PREVIEW_KEY: secret,
    },
    "not-the-owner@example.test",
    "some-token",
    new URL(desiredRulesOrigin + "/rules"),
    { method: "GET" },
  );
  expect(denied.status).toBe(403);
});

test("a modified preview ID cannot authorize a Gmail write", async () => {
  const f = fixture();
  const preview = await f.service.preview(add);
  const original = preview.preview_id!;
  const changed = original.slice(0, 3) + (original[3] === "a" ? "b" : "a") + original.slice(4);
  await expect(f.service.publish({ preview_id: changed })).rejects.toThrow("Invalid preview ID");
  expect(f.writes).toEqual([]);
});

test("replace_all adopts live filters, writes the exact YAML, then plans only the edited rule", async () => {
  const f = fixture();
  const target =
    yaml.replace("updates@example.test", "patched@example.test") +
    `
- name: status
  purpose: Status alerts
  risk: low
  from: status@example.test
  labels: [Other Updates]
`;
  const exact = target.replaceAll("\n", "\r\n");
  const targetRules = readRules(exact).st;
  const rendered = compile(targetRules, {
    commit: "target",
    built,
    yamlSha: sha(exact),
    managedSha: [],
  }).filters;
  const labelIds = new Map(f.mailbox.labels.map(({ name, id }) => [name, id]));
  f.mailbox.filters.push(
    ...rendered.map(({ criteria, add, rem }, index) => ({
      id: "live-" + index,
      criteria,
      action: {
        addLabelIds: add.map((name) => labelIds.get(name) ?? name),
        removeLabelIds: rem.map((name) => labelIds.get(name) ?? name),
      },
    })),
  );
  const preview = await f.service.preview({ action: "replace_all", yaml: exact });
  expect(preview.diff).toMatchObject({
    added: ["status"],
    removed: [],
    changed: [{ name: "newsletters", fields: { from: { changed: true } } }],
  });
  expect(preview.revision).toBe(sha(exact));
  expect(preview.gmail_plan.counts).toEqual({ create: 0, delete: 0, replace: 0 });
  expect(preview.preview_id).toStartWith("v2.");
  expect(f.writes).toEqual([]);
  expect(await f.service.publish({ preview_id: preview.preview_id })).toMatchObject({
    revision: sha(exact),
    gmail_revision: sha(exact),
    apps_script_revision: sha(exact),
  });
  expect(f.writes).toEqual(["script"]);
  expect(readProject(f.script()).yaml).toBe(exact);
  expect(await f.service.read()).toMatchObject({ source: { yaml_sha256: sha(exact) } });

  const next = await f.service.preview({
    action: "update",
    name: "status",
    rule: {
      purpose: "Status alerts",
      risk: "low",
      from: "new-status@example.test",
      labels: ["Other Updates"],
    },
  });
  expect(next.gmail_plan.counts).toEqual({ create: 0, delete: 0, replace: 1 });
  expect(next.gmail_plan.replace[0]).toMatchObject({ next: { name: "status" } });
  expect(next.gmail_plan.replace[0].next).not.toHaveProperty("criteria");
});

test("replace_all reports validation errors by rule and cannot be published with another identity", async () => {
  const f = fixture();
  const invalid = yaml.replace("  ttl: 7d", "  ttl: 10d\n  primary: false");
  await expect(f.service.preview({ action: "replace_all", yaml: invalid })).rejects.toThrow(
    /newsletters: ttl.*\nnewsletters: primary/,
  );
  const preview = await f.service.preview({ action: "replace_all", yaml });
  expect(() => previews(secret, "other-project", owner).open(preview.preview_id!)).toThrow(
    "Invalid preview ID",
  );
  expect(f.writes).toEqual([]);
});

test("the seal refuses a highly compressible preview that its reader could not open", () => {
  const tokens = previewTokens<{ expires: number; value: string }>(
    secret,
    "fixture",
    owner,
    "test",
  );
  const expires = Date.now() + 60_000;
  expect(() => tokens.seal({ expires, value: "x".repeat(1_000_000) })).toThrow("too large");
  const draft = { expires, value: "x".repeat(950_000) };
  expect(tokens.open(tokens.seal(draft))).toEqual(draft);
});
