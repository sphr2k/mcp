import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { makeArtifact, scriptHash, yamlFromScript, type ScriptFile } from "../src/artifact.ts";
import { desiredFilters } from "../src/core/rules.ts";
import type { GFilter } from "../src/core/plan.ts";
import type { Google, Mailbox } from "../src/google.ts";
import { handler } from "../src/http.ts";
import { editRules, readRules, sha } from "../src/rules.ts";
import { checkLock, type Preview, type State, type Store } from "../src/store.ts";

const yaml = `# Keep this comment.
settings:
  ttl_guard: from:protected@example.test
  protected_labels: [Protected]
labels:
- name: Updates
- name: Other Updates
- name: TTL/7d
- name: Protected
rules:
- name: newsletters
  purpose: Newsletter routing
  risk: mid
  from: updates@example.test
  labels: [Updates]
  ttl: 7d
  archive: true
`;
const addresses = ["owner@example.test"];

function fixture() {
  let script: ScriptFile[] = [{ type: "SERVER_JS", name: "Code", source: "// old" }];
  const made = desiredFilters(readRules(yaml).st);
  const old = made[0];
  const mailbox: Mailbox = {
    labels: [
      { id: "Label_1", name: "Updates" },
      { id: "Label_2", name: "TTL/7d" },
      { id: "Label_3", name: "Protected" },
      { id: "Label_4", name: "Other Updates" },
    ],
    filters: [
      {
        id: "old",
        criteria: old.criteria,
        action: { addLabelIds: ["Label_1"], removeLabelIds: ["INBOX"] },
      },
      {
        id: "unmanaged",
        criteria: { from: "someone@example.test" },
        action: { addLabelIds: ["STARRED"] },
      },
    ],
  };
  const writes: string[] = [];
  let refuseScript = true;
  let interruptCreate = false;
  const google: Google = {
    async readMailbox() {
      return structuredClone(mailbox);
    },
    async readScript() {
      return structuredClone(script);
    },
    async writeScript(files) {
      writes.push("script");
      if (refuseScript) throw new Error("Script API unavailable");
      script = structuredClone(files);
    },
    async createLabel(name) {
      throw new Error("Unexpected create " + name);
    },
    async createFilter(filter: Omit<GFilter, "id">) {
      writes.push("create");
      mailbox.filters.push({ ...filter, id: "new-" + writes.length });
      if (interruptCreate) {
        interruptCreate = false;
        throw new Error("Gmail committed the filter but the response timed out");
      }
    },
    async deleteFilter(id) {
      writes.push("delete:" + id);
      mailbox.filters = mailbox.filters.filter((filter) => filter.id !== id);
    },
  };
  const previews = new Map<string, Preview>();
  const revisions = new Map([[sha(yaml), yaml]]);
  let backup: Mailbox | null = null;
  let state: State = {
    head: sha(yaml),
    managed: made.map(({ fp }) => fp),
    gmail: null,
    apps_script: null,
    scriptHash: scriptHash(script),
    pending: null,
    lease: null,
  };
  const store: Store = {
    async state() {
      return structuredClone(state);
    },
    async yaml(id) {
      return revisions.get(id)!;
    },
    async preview(id) {
      return previews.get(id);
    },
    async savePreview(id, value) {
      previews.set(id, value);
    },
    async acquire(_id, token) {
      state.lease = { token, until: Date.now() + 180_000 };
      return structuredClone(state);
    },
    async begin(id, token, draft, snapshot) {
      checkLock(state, token);
      revisions.set(draft.revision, draft.yaml);
      backup = snapshot;
      state = { ...state, head: draft.revision, pending: id, gmail: null, apps_script: null };
    },
    async verified(_id, token, revision, managed) {
      checkLock(state, token);
      state = { ...state, gmail: revision, managed };
    },
    async complete(id, token, revision, digest) {
      checkLock(state, token);
      state = { ...state, apps_script: revision, scriptHash: digest, pending: null };
      previews.get(id)!.completed = true;
    },
    async release() {
      state.lease = null;
    },
  };
  const serve = handler({
    token: "fixture-token",
    store,
    google: () => google,
    selfAddresses: addresses,
  });
  const request = (path: string, data?: unknown, auth = "fixture-token") =>
    serve(
      new Request("https://backend.example.test" + path, {
        method: data === undefined ? "GET" : "POST",
        body: JSON.stringify(data),
        headers: { authorization: "Bearer " + auth },
      }),
    );
  return {
    request,
    writes,
    mailbox,
    script: () => script,
    backup: () => backup,
    store,
    interruptNextCreate: () => {
      interruptCreate = true;
    },
    allowScript: () => {
      refuseScript = false;
    },
  };
}

const change = {
  action: "update",
  name: "newsletters",
  rule: {
    purpose: "Newsletter routing",
    risk: "mid",
    from: "new-source@example.test",
    labels: ["Updates"],
    ttl: "7d",
    archive: true,
  },
};

test("a confirmed revision is published, verified and retried without repeating Gmail mutations", async () => {
  const f = fixture();
  expect((await f.request("/rules", undefined, "wrong")).status).toBe(401);
  const previewResponse = await f.request("/preview", change);
  expect(previewResponse.status).toBe(200);
  const preview = await previewResponse.json();
  expect(preview.diff.before.from).toBe("updates@example.test");
  expect(preview.diff.after.from).toBe("new-source@example.test");
  expect(preview.gmail_plan.remove.map(({ id }: { id: string }) => id)).toEqual(["old"]);
  expect(f.writes).toEqual([]);

  const input = { preview_id: preview.preview_id };
  const interrupted = await (await f.request("/publish", input)).json();
  expect(interrupted).toMatchObject({
    publication: "incomplete",
    gmail_revision: preview.revision,
    apps_script_revision: null,
    failed_target: "apps_script",
    retry_preview_id: preview.preview_id,
  });
  expect(f.writes).toEqual(["create", "create", "delete:old", "script"]);
  expect(f.backup()?.filters.map(({ id }) => id)).toEqual(["old", "unmanaged"]);
  expect(f.mailbox.filters.some(({ id }) => id === "unmanaged")).toBe(true);

  f.allowScript();
  const published = await (await f.request("/publish", input)).json();
  expect(published).toMatchObject({
    publication: "verified",
    gmail_revision: preview.revision,
    apps_script_revision: preview.revision,
  });
  expect(f.writes).toEqual(["create", "create", "delete:old", "script", "script"]);
  expect(yamlFromScript(f.script())).toBe(await f.store.yaml(preview.revision));
  expect(sha(yamlFromScript(f.script()))).toBe(preview.revision);
  expect(
    f
      .script()
      .map(({ name }) => name)
      .sort(),
  ).toEqual(["Code", "RulesYaml", "appsscript"]);
  expect(await (await f.request("/publish", input)).json()).toEqual(published);
});

test("resumes a Gmail mutation whose response timed out after the filter was created", async () => {
  const f = fixture();
  f.allowScript();
  f.interruptNextCreate();
  const preview = await (await f.request("/preview", change)).json();
  const input = { preview_id: preview.preview_id };
  const failed = await (await f.request("/publish", input)).json();
  expect(failed).toMatchObject({ publication: "incomplete", failed_target: "gmail" });
  expect(f.writes).toEqual(["create"]);
  expect(f.mailbox.filters.some(({ id }) => id === "old")).toBe(true);
  const retry = await (await f.request("/publish", input)).json();
  expect(retry).toMatchObject({ publication: "verified", gmail_revision: preview.revision });
  expect(f.writes).toEqual(["create", "create", "delete:old", "script"]);
});

test("publishes a TTL filter shared by rules with different sorting labels only once", async () => {
  const f = fixture();
  f.allowScript();
  const preview = await (
    await f.request("/preview", {
      action: "add",
      rule: {
        ...change.rule,
        name: "other-newsletters",
        from: "updates@example.test",
        labels: ["Other Updates"],
      },
    })
  ).json();
  expect(
    preview.gmail_plan.create.filter(({ add }: { add: string[] }) => add.includes("TTL/7d")),
  ).toHaveLength(1);
  const published = await (await f.request("/publish", { preview_id: preview.preview_id })).json();
  expect(published).toMatchObject({ publication: "verified", gmail_revision: preview.revision });
  expect(f.writes).toEqual(["create", "create", "script"]);
});

test("rejects a stale Gmail preview before saving or mutating the publication", async () => {
  const f = fixture();
  const preview = await (await f.request("/preview", change)).json();
  f.mailbox.filters = f.mailbox.filters.filter(({ id }) => id !== "old");
  const response = await f.request("/publish", { preview_id: preview.preview_id });
  expect(response.status).toBe(409);
  expect(f.writes).toEqual([]);
  expect(f.backup()).toBeNull();
  expect((await f.store.state()).head).toBe(sha(yaml));
});

test("add then remove preserves other rules and YAML comments", () => {
  const added = editRules(yaml, {
    action: "add",
    after: "newsletters",
    rule: {
      name: "alerts",
      purpose: "Alert routing",
      risk: "low",
      from: "alerts@example.test",
      labels: ["Updates"],
    },
  });
  expect(added.st.rules.map(({ name }) => name)).toEqual(["newsletters", "alerts"]);
  const removed = editRules(added.yaml, { action: "remove", name: "alerts" });
  expect(removed.yaml).toContain("# Keep this comment.");
  expect(removed.st).toEqual(readRules(yaml).st);
});

test("the compiled Apps Script daily run recognizes due mail and skips inbox and protected mail", async () => {
  const bundle = await makeArtifact(yaml, "2026-12-13T04:00:00Z", addresses);
  const code = bundle.find(({ name }) => name === "Code")!.source;
  const { labels } = fixture().mailbox;
  const writes: string[] = [];
  const queries: string[] = [];
  const now = Date.now();
  const labelsById: Record<string, string[]> = {
    due: ["Label_2"],
    inbox: ["Label_2", "INBOX"],
    protected: ["Label_2", "Label_3"],
    promo: ["Label_2", "INBOX", "CATEGORY_PROMOTIONS"],
    starred: ["Label_2", "STARRED"],
    replied: ["Label_2"],
  };
  const context = {
    Gmail: {
      Users: {
        Settings: { Filters: { list: () => ({}) } },
        Labels: { list: () => ({ labels }) },
        Messages: {
          list: (_id: string, { q }: { q: string }) => {
            queries.push(q);
            return {
              messages: q.includes('label:"ttl-7d"')
                ? Object.keys(labelsById).map((id) => ({ id, threadId: id }))
                : [],
            };
          },
          get: (_id: string, id: string) => ({
            id,
            threadId: id,
            internalDate: now - 8 * 86400_000,
            labelIds: labelsById[id],
          }),
          trash: (_id: string, id: string) => writes.push(id),
        },
        Threads: {
          list: () => ({ threads: [{ id: "replied" }] }),
          get: () => ({ messages: [{ id: "reply", internalDate: now, labelIds: ["SENT"] }] }),
        },
      },
    },
    Utilities: { sleep: () => {} },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    console: { log: () => {} },
  };
  const result = runInNewContext(code + "\ndaily()", context);
  expect(result.ttl).toBe("DRY_RUN: due 2, trashed 0, skipped 4");
  expect(queries.some((query) => query.includes("after:") && query.includes("before:"))).toBe(true);
  expect(writes).toEqual([]);
});
