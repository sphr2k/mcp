import { computePlan, type Plan } from "./core/plan";
import { desiredFilters, type Desired, type State } from "./core/rules";
import { userLabels } from "./core/util";
import { applyPlan, type Google, type Mailbox } from "./google";
import { maxPreviewLength, previews, restoreYaml, yamlDelta, type Operations } from "./preview";
import { projectFiles, readProject, scriptHash } from "./project";
import { editRules, readRules, record, RequestError, sha } from "./rules";

function plan(st: State, mailbox: Mailbox, managed: string[]) {
  // The fingerprint omits forwarding. A forwarding or trash/spam rule may
  // neither satisfy a desired filter nor be removed by this publisher.
  const filters = mailbox.filters.filter(
    ({ action }) =>
      !action?.forward &&
      ![...(action?.addLabelIds ?? []), ...(action?.removeLabelIds ?? [])].some(
        (id) => id === "TRASH" || id === "SPAM",
      ),
  );
  const fingerprints = new Set(managed);
  const isManaged = (fp: string) => fingerprints.has(sha(fp));
  const result = computePlan(
    desiredFilters(st),
    st.labels.map(({ name }) => name),
    filters,
    mailbox.labels,
    isManaged,
  );
  result.del = result.del.filter(({ fp }) => isManaged(fp));
  return result;
}

const operations = (p: Plan) => ({
  create: p.create.map(({ fp }) => fp).sort(),
  remove: p.del.map(({ id, fp }) => JSON.stringify([id, fp])).sort(),
  labels: [...p.missingLabels].sort(),
});

function describePlan(p: Plan, previous: Desired[], includeCriteria: boolean) {
  const oldNames = new Map(previous.map(({ fp, name }) => [fp, name]));
  const filter = ({ criteria, add, rem }: Desired | Plan["del"][number]) => ({
    add,
    rem,
    ...(includeCriteria ? { criteria } : {}),
  });
  const create = [];
  const replace = [];
  const remove = new Set(p.del);
  for (const added of p.create) {
    const next = { name: added.name, ...filter(added) };
    const original = [...remove].find((item) => oldNames.get(item.fp) === added.name);
    if (!original) {
      create.push(next);
      continue;
    }
    replace.push({ previous: { id: original.id, ...filter(original) }, next });
    remove.delete(original);
  }
  return {
    create,
    remove: [...remove].map((item) => ({
      id: item.id,
      name: oldNames.get(item.fp),
      ...filter(item),
    })),
    replace,
    labels_to_create: p.missingLabels,
    counts: { create: create.length, delete: remove.size, replace: replace.length },
  };
}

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

const hasChanges = (p: Plan) => p.create.length + p.del.length + p.missingLabels.length > 0;
const scope = (p: Operations, approved: Operations) =>
  (Object.keys(p) as Array<keyof Operations>).every((key) =>
    p[key].every((item) => approved[key].includes(item)),
  );

function requireYaml(yaml: string | null): string {
  if (yaml === null) {
    throw new RequestError(
      409,
      "Import the recovered YAML snapshot into Apps Script before publishing.",
    );
  }
  return yaml;
}

export function desiredRules(google: Google, tokens: ReturnType<typeof previews>) {
  return {
    async read(name?: string) {
      const current = readProject(await google.readScript());
      const { source, rules, filters } = current.compiled;
      if (name === undefined) {
        return {
          source,
          yaml_snapshot: current.yaml !== null,
          rules: rules.map(({ name, purpose, labels, ttl }) => ({ name, purpose, labels, ttl })),
        };
      }
      const rule = rules.find((entry) => entry.name === name);
      if (!rule) throw new RequestError(404, "Rule not found.");
      return {
        source,
        rule,
        filters: filters
          .filter((entry) => entry.rule === name)
          .map(({ name, criteria, add, rem }) => ({ name, criteria, add, rem })),
      };
    },
    async preview(change: unknown) {
      const [files, gmail] = await Promise.all([google.readScript(), google.readMailbox()]);
      const current = readProject(files);
      const base = requireYaml(current.yaml);
      const { yaml, diff, st, warnings } = editRules(base, change);
      const p = plan(st, gmail, current.compiled.managed_sha256);
      const blockers = guards(p);
      const built = new Date().toISOString();
      const revision = sha(yaml);
      const target = scriptHash(projectFiles(files, yaml, built));
      const includeCriteria = record(change) && change.include_criteria === true;
      const isReplacement = record(change) && change.action === "replace_all";
      return {
        preview_id: blockers.length
          ? null
          : tokens.seal({
              change: isReplacement ? null : change,
              ...(isReplacement ? { replacement: yamlDelta(base, yaml) } : {}),
              revision,
              project: scriptHash(files),
              target,
              operations: operations(p),
              built,
              expires: Date.now() + 30 * 60_000,
            }),
        revision,
        base_revision: current.compiled.source.yaml_sha256,
        warnings,
        blockers,
        diff,
        gmail_plan: describePlan(p, current.compiled.filters, includeCriteria),
      };
    },
    async publish(input: unknown) {
      if (
        !record(input) ||
        Object.keys(input).length !== 1 ||
        typeof input.preview_id !== "string" ||
        input.preview_id.length > maxPreviewLength
      )
        throw new RequestError(400, "A valid preview_id is required.");
      const draft = tokens.open(input.preview_id);
      const [files, gmail] = await Promise.all([google.readScript(), google.readMailbox()]);
      const currentHash = scriptHash(files);
      const current = readProject(files);
      const done = currentHash === draft.target;
      if (!done && currentHash !== draft.project) {
        throw new RequestError(409, "Apps Script has changed since the preview.");
      }
      const base = requireYaml(current.yaml);
      const yaml = done
        ? base
        : draft.replacement
          ? restoreYaml(base, draft.replacement)
          : editRules(base, draft.change).yaml;
      const { st } = readRules(yaml);
      const artifact = done ? files : projectFiles(files, yaml, draft.built);
      if (sha(yaml) !== draft.revision || scriptHash(artifact) !== draft.target) {
        throw new RequestError(409, "The preview no longer produces the same revision.");
      }
      const p = plan(st, gmail, current.compiled.managed_sha256);
      // A retry can have fewer operations because an earlier request applied some.
      // It may never create or remove a filter outside the signed preview.
      if ((done && hasChanges(p)) || guards(p).length || !scope(operations(p), draft.operations)) {
        throw new RequestError(409, "Gmail has changed beyond the reviewed plan.");
      }
      let gmailRevision: string | null = null;
      let scriptRevision: string | null = done
        ? draft.revision
        : current.compiled.source.yaml_sha256;
      let target = "gmail";
      try {
        if (hasChanges(p)) await applyPlan(google, p);
        const wanted = desiredFilters(st).map(({ fp }) => sha(fp));
        const residual = plan(st, await google.readMailbox(), [
          ...current.compiled.managed_sha256,
          ...wanted,
        ]);
        if (hasChanges(residual)) throw new Error("Gmail readback differs from the preview.");
        gmailRevision = draft.revision;
        target = "apps_script";
        const beforePush = scriptHash(await google.readScript());
        if (beforePush !== draft.target) {
          if (beforePush !== draft.project)
            throw new Error("Apps Script changed during publication.");
          scriptRevision = null;
          await google.writeScript(artifact);
        }
        const after = await google.readScript();
        if (scriptHash(after) !== draft.target || readProject(after).yaml !== yaml) {
          throw new Error("Apps Script readback differs from the preview.");
        }
        return {
          publication: "verified",
          revision: draft.revision,
          gmail_revision: gmailRevision,
          apps_script_revision: draft.revision,
        };
      } catch {
        return {
          publication: "incomplete",
          failed_target: target,
          gmail_revision: gmailRevision,
          apps_script_revision: scriptRevision,
          retry_preview_id: input.preview_id,
        };
      }
    },
  };
}
