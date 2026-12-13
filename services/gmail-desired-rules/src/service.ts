import { randomUUID } from "node:crypto";
import { makeArtifact, scriptHash, yamlFromScript } from "./artifact.ts";
import { computePlan, type Plan } from "./core/plan.ts";
import { desiredFilters, type State as Rules } from "./core/rules.ts";
import { userLabels } from "./core/util.ts";
import { applyPlan, type Google, type Mailbox } from "./google.ts";
import { editRules, readRules, RequestError, sha } from "./rules.ts";
import type { State, Store } from "./store.ts";

function plan(st: Rules, mailbox: Mailbox, managed: string[]) {
  // A forwarding or trash/spam rule can have the same fingerprint as a safe rule.
  // Leave those rules alone and keep them out of matching and duplicate removal.
  const filters = mailbox.filters.filter(
    ({ action }) =>
      !action?.forward &&
      ![...(action?.addLabelIds ?? []), ...(action?.removeLabelIds ?? [])].some(
        (label) => label === "TRASH" || label === "SPAM",
      ),
  );
  const fingerprints = new Set(managed);
  const p = computePlan(
    desiredFilters(st),
    st.labels.map(({ name }) => name),
    filters,
    mailbox.labels,
    (fingerprint) => fingerprints.has(fingerprint),
  );
  p.del = p.del.filter(({ fp }) => fingerprints.has(fp));
  return p;
}

const operations = (p: Plan) => ({
  create: p.create.map(({ fp }) => fp).sort(),
  remove: p.del.map(({ id, fp }) => JSON.stringify([id, fp])).sort(),
  labels: [...p.missingLabels].sort(),
});

function guards(p: Plan): string[] {
  const blockers: string[] = [];
  if (p.del.length > 25) blockers.push("Publication would remove more than 25 filters.");
  for (const { add, rem, name } of p.create) {
    if (
      userLabels(add).length > 1 ||
      rem.includes("CATEGORY_PERSONAL") ||
      [...add, ...rem].some((label) => label === "SPAM" || label === "TRASH")
    ) {
      blockers.push("Unsafe Gmail filter action in " + name + ".");
    }
  }
  return blockers;
}

const pending = (p: Plan) => p.create.length + p.del.length + p.missingLabels.length;
const status = (state: State) => ({
  desired_revision: state.head,
  gmail_revision: state.gmail,
  apps_script_revision: state.apps_script,
  pending_preview_id: state.pending,
});

export function desiredRules(store: Store, google: Google, addresses: string[]) {
  return {
    async read(name?: string) {
      const current = await store.state();
      const { st } = readRules(await store.yaml(current.head));
      if (name === undefined) {
        return {
          ...status(current),
          rules: st.rules.map(({ name, purpose, labels, ttl }) => ({ name, purpose, labels, ttl })),
        };
      }
      const rule = st.rules.find((entry) => entry.name === name);
      if (!rule) throw new RequestError(404, "Rule not found.");
      const filters = desiredFilters(st)
        .filter((entry) => entry.rule === name)
        .map(({ name, criteria, add, rem }) => ({ name, criteria, add, rem }));
      return { ...status(current), rule, filters };
    },
    async preview(change: unknown) {
      const current = await store.state();
      if (current.pending) throw new RequestError(409, "Finish the pending publication first.");
      const { yaml, diff, st, warnings } = editRules(await store.yaml(current.head), change);
      const revision = sha(yaml);
      const [mailbox, script, artifact] = await Promise.all([
        google.readMailbox(),
        google.readScript(),
        makeArtifact(yaml, new Date().toISOString(), addresses),
      ]);
      const p = plan(st, mailbox, current.managed);
      const liveScriptHash = scriptHash(script);
      const blockers = guards(p);
      if (liveScriptHash !== current.scriptHash)
        blockers.push("Apps Script changed since the last verified publication.");
      const id = randomUUID();
      if (!blockers.length) {
        await store.savePreview(id, {
          base: current.head,
          revision,
          yaml,
          artifact,
          gmailPlan: operations(p),
          scriptHash: liveScriptHash,
          expires: Date.now() + 30 * 60_000,
          completed: false,
        });
      }
      return {
        preview_id: blockers.length ? null : id,
        base_revision: current.head,
        revision,
        diff,
        warnings,
        blockers,
        gmail_plan: {
          create: p.create.map(({ name, criteria, add, rem }) => ({ name, criteria, add, rem })),
          remove: p.del.map(({ id, criteria, add, rem }) => ({ id, criteria, add, rem })),
          labels_to_create: p.missingLabels,
        },
      };
    },
    async publish(id: string) {
      const token = randomUUID();
      const initial = await store.acquire(id, token);
      try {
        const draft = await store.preview(id);
        if (!draft) throw new RequestError(404, "Preview not found.");
        if (draft.completed)
          return { ...status(initial), publication: "verified", revision: draft.revision };
        const resuming = initial.pending === id;
        if (!resuming && (initial.head !== draft.base || draft.expires < Date.now())) {
          throw new RequestError(409, "The preview expired or its rule revision changed.");
        }
        const { st } = readRules(draft.yaml);
        const artifactHash = scriptHash(draft.artifact);
        if (sha(draft.yaml) !== draft.revision || yamlFromScript(draft.artifact) !== draft.yaml) {
          throw new Error("Stored publication artifact is invalid.");
        }
        const [mailbox, script] = await Promise.all([google.readMailbox(), google.readScript()]);
        const liveScriptHash = scriptHash(script);
        const p = plan(st, mailbox, initial.managed);
        const wanted = operations(p);
        if (
          guards(p).length ||
          (!resuming && JSON.stringify(wanted) !== JSON.stringify(draft.gmailPlan)) ||
          (resuming &&
            (Object.keys(wanted) as Array<keyof typeof wanted>).some((key) =>
              wanted[key].some((item) => !draft.gmailPlan[key].includes(item)),
            ))
        ) {
          throw new RequestError(409, "Gmail has changed beyond the reviewed plan.");
        }
        if (liveScriptHash !== draft.scriptHash && !(resuming && liveScriptHash === artifactHash)) {
          throw new RequestError(409, "Apps Script has changed since the preview.");
        }
        if (!resuming) await store.begin(id, token, draft, mailbox);
        let target = "gmail";
        try {
          if (pending(p)) await applyPlan(google, p);
          const managed = desiredFilters(st)
            .map(({ fp }) => fp)
            .sort();
          const verified = plan(st, await google.readMailbox(), [...initial.managed, ...managed]);
          if (pending(verified)) throw new Error("Gmail readback differs from the preview.");
          await store.verified(id, token, draft.revision, managed);
          target = "apps_script";
          const beforePush = scriptHash(await google.readScript());
          if (beforePush !== artifactHash) {
            if (beforePush !== draft.scriptHash)
              throw new Error("Apps Script changed during publication.");
            await google.writeScript(draft.artifact);
          }
          const after = await google.readScript();
          if (scriptHash(after) !== artifactHash || yamlFromScript(after) !== draft.yaml) {
            throw new Error("Apps Script readback differs from the preview.");
          }
          await store.complete(id, token, draft.revision, artifactHash);
        } catch {
          return {
            ...status(await store.state()),
            publication: "incomplete",
            failed_target: target,
            retry_preview_id: id,
          };
        }
        return {
          ...status(await store.state()),
          publication: "verified",
          revision: draft.revision,
        };
      } finally {
        await store.release(token);
      }
    },
  };
}
