import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { backfill } from "./backfill";
import { compile } from "./core/rules";
import type { Google } from "./google";
import { triage, type MailApi } from "./mail";
import { previewTokens } from "./preview";
import type { ScriptFile } from "./project";
import { readRules, sha } from "./rules";
import { ttlTools } from "./ttl";
import { withTtlTelemetry } from "./ttl-telemetry";

const secret = "x".repeat(32);
const owner = "owner@example.test";
const scriptId = "test-script";
const yaml = `
settings:
  protected_labels: [Protected]
  ttl_guard: from:do-not-trash@example.test
labels:
- name: Updates
- name: Protected
- name: TTL/7d
rules:
- name: updates
  risk: mid
  purpose: Updates for the inbox
  from: updates@example.test
  labels: [Updates]
  ttl: 7d
  archive: true
- name: protected
  risk: low
  purpose: Preserve important mail
  subject: protected
  labels: [Protected]
`;

const runtime = `
const Gmail = { Users: { Messages: { trash(user, id) { trash.push(id); } } } };
function runTtl(dryRun) {
  const nameById = { inbox: "Updates" };
  const id = "target";
  const pre = 7;
  const ids = ["inbox"];
  const candidates = {};
  candidates[id] = { days: pre, subject: "private" };
  const res = { dryRun, due: 1, skipped: 0, trashed: 0 };
  if (!dryRun) ids.map(() => {
    Gmail.Users.Messages.trash("me", id);
    res.trashed++;
  });
  return res;
}
function daily() {
  const out = {};
  const t = runTtl(CONFIG.DRY_RUN);
  out.ttl = (t.dryRun ? "DRY_RUN" : "LIVE");
  return out;
}
`;

function fixtureGoogle() {
  const { st } = readRules(yaml);
  const compiled = compile(st, {
    commit: "test",
    yamlSha: sha(yaml),
    managedSha: [],
    built: "test",
  });
  let files: ScriptFile[] = [
    {
      name: "Code",
      type: "SERVER_JS",
      source:
        'var CONFIG = {"DRY_RUN":true,"SYNC_MODE":"PLAN","MAX_TRASH_PER_RUN":200};\n' +
        'var BUILD = {"commit":"old"};\n' +
        "var RULES = " +
        JSON.stringify(compiled) +
        ";\n" +
        runtime,
    },
  ];
  const writes: ScriptFile[][] = [];
  const google: Google = {
    async readScript() {
      return files;
    },
    async writeScript(output) {
      files = output;
      writes.push(output);
    },
    async readMailbox() {
      throw new Error("Unneeded Gmail read");
    },
    async createLabel() {
      throw new Error("Unneeded Gmail write");
    },
    async createFilter() {
      throw new Error("Unneeded Gmail write");
    },
    async deleteFilter() {
      throw new Error("Unneeded Gmail write");
    },
  };
  return { google, writes };
}

function fixtureMail() {
  const applied = new Map<string, Set<string>>([
    ["safe", new Set(["INBOX"])],
    ["protected", new Set(["INBOX"])],
  ]);
  let reject = false;
  const writes: Array<{ ids: string[]; add: string[]; remove: string[] }> = [];
  const mail: MailApi = {
    async labels() {
      return [
        { name: "Updates", id: "Label_Updates", type: "user" },
        { name: "Protected", id: "Label_Protected", type: "user" },
        { name: "TTL/7d", id: "Label_TTL", type: "user" },
        { name: "TRASH", id: "TRASH", type: "system" },
      ];
    },
    async messages({ query, page }) {
      if (query === "from:test")
        return page ? { ids: ["protected"] } : { ids: ["safe"], next: "next" };
      if (query.startsWith("subject:(protected)")) return { ids: ["protected"] };
      const ids = [...applied]
        .filter(
          ([, labels]) =>
            (!query.includes('-label:"updates"') || !labels.has("Label_Updates")) &&
            (!query.includes('-label:"ttl-7d"') || !labels.has("Label_TTL")) &&
            (!query.includes("in:inbox") || labels.has("INBOX")),
        )
        .map(([id]) => id);
      return { ids };
    },
    async message(id) {
      return {
        id,
        threadId: "thread",
        internalDate: "12",
        labelIds: ["CATEGORY_UPDATES"],
        payload: {
          headers: [
            { name: "From", value: "test@example.test" },
            { name: "Subject", value: "Example" },
          ],
        },
        snippet: "preview",
      };
    },
    async modify(ids, add, remove) {
      if (reject) {
        reject = false;
        throw new Error("Gmail busy");
      }
      writes.push({ ids, add, remove });
      for (const id of ids) {
        const labels = applied.get(id)!;
        for (const label of add) labels.add(label);
        for (const label of remove) labels.delete(label);
      }
    },
  };
  return {
    mail,
    writes,
    applied,
    failOnce: () => {
      reject = true;
    },
  };
}

test("backfill previews counts, never moves protected matches to archive and resumes without moving Primary", async () => {
  const g = fixtureGoogle();
  const f = fixtureMail();
  const service = backfill(g.google, f.mail, previewTokens(secret, scriptId, owner, "backfill"));
  const preview = await service.preview({ rules: ["updates"], archive: true });
  expect(preview.rules[0]).toMatchObject({ matched: 2, to_archive: 1, ttl_labels: ["TTL/7d"] });
  expect(f.writes).toEqual([]);

  f.failOnce();
  const interrupted = await service.publish(preview.preview_id!);
  expect(interrupted).toMatchObject({
    publication: "incomplete",
    retry_preview_id: preview.preview_id,
  });
  const result = await service.publish(preview.preview_id!);
  expect(result).toEqual({ publication: "complete", updated: 2 });
  expect(f.applied.get("protected")).toEqual(new Set(["INBOX", "Label_TTL", "Label_Updates"]));
  expect(f.applied.get("safe")).toEqual(new Set(["Label_TTL", "Label_Updates"]));
  expect(await service.publish(preview.preview_id!)).toEqual({
    publication: "complete",
    updated: 0,
  });
  expect(f.writes).toHaveLength(2);
});

test("triage binds pagination to the query and only changes supported message labels", async () => {
  const f = fixtureMail();
  const service = triage(f.mail, previewTokens(secret, scriptId, owner, "messages"));
  const page = await service.list({ query: "from:test", limit: 1 });
  expect(page.messages[0]).toMatchObject({
    id: "safe",
    from: "test@example.test",
    category: "CATEGORY_UPDATES",
  });
  await expect(
    service.list({ query: "from:other", since_cursor: page.next_cursor }),
  ).rejects.toThrow("another Gmail query");
  expect((await service.list({ since_cursor: page.next_cursor })).messages[0].id).toBe("protected");

  await expect(service.modify({ ids: ["safe"], add: ["TRASH"] })).rejects.toThrow(
    "Only user labels",
  );
  expect(f.writes).toEqual([]);
  expect(
    await service.modify({
      ids: ["safe", "safe"],
      add: ["Updates", "CATEGORY_PERSONAL"],
      remove: ["CATEGORY_UPDATES"],
    }),
  ).toEqual({ updated: 1 });
  expect(f.writes[0]).toEqual({
    ids: ["safe"],
    add: ["Label_Updates", "CATEGORY_PERSONAL"],
    remove: ["CATEGORY_UPDATES"],
  });
});

test("TTL configuration needs its own confirmed preview and verifies Apps Script readback", async () => {
  const f = fixtureGoogle();
  const service = ttlTools(
    f.google,
    previewTokens(secret, scriptId, owner, "ttl"),
    async () => {
      throw new Error("Unexpected read");
    },
    scriptId,
    undefined,
  );
  const preview = await service.preview({ dry_run: false });
  expect(preview).toMatchObject({ before: true, after: false });
  expect(f.writes).toEqual([]);
  expect(await service.publish(preview.preview_id)).toEqual({
    publication: "verified",
    dry_run: false,
  });
  expect(await service.read()).toMatchObject({ dry_run: false, telemetry: true });
  expect(await service.publish(preview.preview_id)).toEqual({
    publication: "verified",
    dry_run: false,
  });
  expect(f.writes).toHaveLength(1);
});

test("TTL telemetry preserves mutations and keeps messages out of aggregate logs", async () => {
  const f = fixtureGoogle();
  const code = withTtlTelemetry((await f.google.readScript())[0].source);
  expect(withTtlTelemetry(code)).toBe(code);
  const run = (dryRun: boolean) => {
    const trash: string[] = [];
    const metrics: unknown[] = [];
    const ctx = { trash, console: { log: (data: unknown) => metrics.push(data) } };
    runInNewContext(code + "\nCONFIG.DRY_RUN = " + dryRun + "; daily();", ctx);
    return { trash, metrics };
  };
  expect(run(true)).toMatchObject({ trash: [], metrics: [{ trashed: 0, trashedByRule: {} }] });
  const applied = run(false);
  expect(applied).toMatchObject({
    trash: ["target"],
    metrics: [{ trashed: 1, trashedByRule: { updates: 1 } }],
  });
  expect(JSON.stringify(applied.metrics)).not.toContain("private");
});

test("TTL runs distinguish runtime status from unavailable log counts", async () => {
  const f = fixtureGoogle();
  const calls: string[] = [];
  const make = (fail: boolean) =>
    ttlTools(
      f.google,
      previewTokens(secret, scriptId, owner, "ttl"),
      async (url) => {
        calls.push(url);
        if (url.startsWith("https://script.googleapis.com/"))
          return Response.json({
            processes: [
              {
                functionName: "daily",
                processType: "TIME_DRIVEN",
                processStatus: "COMPLETED",
                startTime: "today",
              },
            ],
          });
        if (fail) throw new Error("Logging unavailable");
        return Response.json({
          entries: [
            {
              timestamp: "today",
              jsonPayload: {
                message: "gmail_desired_rules_ttl_v1",
                trashed: 1,
                trashedByRule: { updates: 1 },
              },
            },
          ],
        });
      },
      scriptId,
      "fixture-project",
    );
  expect(await make(false).runs(10)).toMatchObject({
    runs: [{ status: "COMPLETED" }],
    telemetry_status: "available",
    counts: [{ trashed: 1, trashed_by_rule: { updates: 1 } }],
  });
  expect(await make(true).runs(10)).toMatchObject({
    runs: [{ status: "COMPLETED" }],
    telemetry_status: "unavailable",
    counts: [],
  });
  expect(calls[0]).toContain("scriptProcessFilter.functionName=daily");
});
