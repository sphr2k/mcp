import { isUserLabel, type Compiled, type Criteria } from "./core/rules";
import type { Google } from "./google";
import { batchSize, inGroups, type MailApi } from "./mail";
import { previewTokens } from "./preview";
import { readProject, scriptHash } from "./project";
import { record, RequestError } from "./rules";

const filtersScope = "-in:sent -in:drafts -in:chats -in:trash -in:spam";
const maxMessages = 2000;
const mailboxLabel = (label: string) =>
  "label:" + JSON.stringify(label.toLowerCase().replace(/[ /]/g, "-"));

interface Selection {
  rules?: string[];
  archive: boolean;
}
interface Operations {
  add: string[];
  archive: boolean;
}
interface Approved extends Operations {
  ids: string[];
}
interface BackfillPreview {
  project: string;
  selection: Selection;
  approved: Approved[];
  expires: number;
}

function criteriaToSearch(criteria: Criteria) {
  // Same grouped criteria as gmctl. Translate size explicitly to avoid making
  // a backfill's search broader than its filter.
  const parts: string[] = [];
  for (const key of ["from", "to", "subject"]) {
    if (criteria[key]) parts.push(key + ":(" + criteria[key] + ")");
  }
  if (criteria.query) parts.push("(" + criteria.query + ")");
  if (criteria.negatedQuery) parts.push("-(" + criteria.negatedQuery + ")");
  if (criteria.hasAttachment) parts.push("has:attachment");
  if (criteria.size !== undefined || criteria.sizeComparison !== undefined) {
    const operator =
      criteria.sizeComparison === "larger"
        ? "larger"
        : criteria.sizeComparison === "smaller"
          ? "smaller"
          : null;
    if (!operator || !/^\d+$/.test(String(criteria.size))) {
      throw new RequestError(422, "Backfill requires an explicit Gmail size comparison.");
    }
    parts.push(operator + ":" + criteria.size);
  }
  if (!parts.length) throw new RequestError(422, "Backfill requires searchable Gmail criteria.");
  return parts.join(" ") + " " + filtersScope;
}

function selection(input: unknown): Selection {
  if (
    !record(input) ||
    (input.archive !== undefined && typeof input.archive !== "boolean") ||
    (input.rules !== undefined &&
      (!Array.isArray(input.rules) ||
        !input.rules.length ||
        input.rules.some((rule) => typeof rule !== "string" || !rule)))
  ) {
    throw new RequestError(400, "Provide valid rule names and an optional archive flag.");
  }
  return { rules: input.rules as string[] | undefined, archive: input.archive === true };
}

export function backfill(
  google: Google,
  mail: MailApi,
  tokens: ReturnType<typeof previewTokens<BackfillPreview>>,
) {
  async function plan(compiled: Compiled, selected: Selection) {
    const labels = await mail.labels();
    const available = new Map(
      labels.filter(({ type }) => type !== "system").map(({ name, id }) => [name, id]),
    );
    const all = new Map<string, { criteria: Criteria; add: Set<string>; archive: boolean }>();
    for (const filter of compiled.filters) {
      // Ignore actionless copies of rules that only change system labels.
      const user = filter.add.filter(isUserLabel);
      if (!user.length && !(selected.archive && filter.rem.includes("INBOX"))) continue;
      const base = all.get(filter.rule) ?? {
        criteria: filter.criteria,
        add: new Set<string>(),
        archive: false,
      };
      for (const label of user) base.add.add(label);
      base.archive ||= selected.archive && filter.rem.includes("INBOX");
      all.set(filter.rule, base);
    }
    const names = selected.rules ? [...new Set(selected.rules)] : [...all.keys()];
    if (selected.rules?.some((name) => !compiled.rules.some((rule) => rule.name === name))) {
      throw new RequestError(404, "A selected backfill rule was not found.");
    }
    const requested = names.flatMap((name) => {
      const job = all.get(name);
      return job ? [{ name, ...job, query: criteriaToSearch(job.criteria) }] : [];
    });
    const missing = [...new Set(requested.flatMap(({ add }) => [...add]))].filter(
      (label) => !available.has(label),
    );
    if (missing.length)
      throw new RequestError(409, "Publish the required Gmail labels first: " + missing.join(", "));
    const lists = new Map<string, Promise<string[]>>();
    function search(query: string) {
      const cached = lists.get(query);
      if (cached) return cached;
      const lookup = (async () => {
        const ids = new Set<string>();
        let page: string | undefined;
        for (let count = 0; count < 10; count++) {
          const result = await mail.messages({ query, limit: 500, page });
          for (const id of result.ids) ids.add(id);
          if (!result.next) return [...ids].sort();
          page = result.next;
        }
        // Never present a Gmail estimate as the exact number of matches.
        throw new RequestError(
          422,
          "A rule matches more than 5000 results. Use a narrower rule for backfill.",
        );
      })();
      lists.set(query, lookup);
      return lookup;
    }
    const protectedLabels = compiled.ttl.protected_labels;
    const protectedIds = new Set<string>();
    if (requested.some((job) => job.archive)) {
      const protection = [...all.values()].filter(({ add }) =>
        protectedLabels.some((label) => add.has(label)),
      );
      const matches = await inGroups(protection, 6, ({ criteria }) =>
        search(criteriaToSearch(criteria)),
      );
      for (const ids of matches) for (const id of ids) protectedIds.add(id);
    }
    const ops = new Map<string, { add: Set<string>; archive: boolean }>();
    const forId = (id: string) => {
      let entry = ops.get(id);
      if (!entry) {
        entry = { add: new Set(), archive: false };
        ops.set(id, entry);
      }
      return entry;
    };
    const summaries = await inGroups(requested, 4, async ({ name, query, add, archive }) => {
      const matched = await search(query);
      const labelsToAdd = await inGroups([...add], 3, async (label) => {
        const ids = await search(query + " -" + mailboxLabel(label));
        for (const id of ids) forId(id).add.add(label);
        return { label, count: ids.length };
      });
      const eligible = archive
        ? (
            await search(
              [
                query,
                "in:inbox",
                "-is:starred",
                ...protectedLabels.map((label) => "-" + mailboxLabel(label)),
              ].join(" "),
            )
          ).filter((id) => !protectedIds.has(id))
        : [];
      for (const id of eligible) forId(id).archive = true;
      return {
        rule: name,
        matched: matched.length,
        labels_to_add: labelsToAdd,
        ttl_labels: [...add].filter((label) => label.startsWith("TTL/")),
        archive,
        to_archive: eligible.length,
        sample_ids: matched.slice(0, 3),
      };
    });
    return { available, ops, summaries };
  }

  return {
    async preview(input: unknown) {
      const selected = selection(input);
      const files = await google.readScript();
      const compiled = readProject(files).compiled;
      const { ops, summaries } = await plan(compiled, selected);
      const groups = new Map<string, Approved>();
      for (const [id, op] of [...ops]
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, maxMessages)) {
        const add = [...op.add].sort();
        const key = JSON.stringify([add, op.archive]);
        const group = groups.get(key) ?? { add, archive: op.archive, ids: [] };
        group.ids.push(id);
        groups.set(key, group);
      }
      const approved = [...groups.values()];
      return {
        rules: summaries,
        to_change: ops.size,
        proposed: Math.min(ops.size, maxMessages),
        remaining: Math.max(0, ops.size - maxMessages),
        preview_id: approved.length
          ? tokens.seal({
              project: scriptHash(files),
              selection: selected,
              approved,
              expires: Date.now() + 30 * 60_000,
            })
          : null,
      };
    },
    async publish(id: string) {
      const draft = tokens.open(id);
      const files = await google.readScript();
      if (scriptHash(files) !== draft.project)
        throw new RequestError(409, "The rules changed since the backfill preview.");
      const { ops, available } = await plan(readProject(files).compiled, draft.selection);
      const groups = new Map<string, { ids: string[]; add: string[]; remove: string[] }>();
      for (const approved of draft.approved) {
        for (const messageId of approved.ids) {
          const current = ops.get(messageId);
          if (!current) continue;
          const add = approved.add
            .filter((label) => current.add.has(label))
            .map((label) => available.get(label)!);
          const remove = approved.archive && current.archive ? ["INBOX"] : [];
          if (!add.length && !remove.length) continue;
          const key = JSON.stringify([add, remove]);
          const group = groups.get(key) ?? { add, remove, ids: [] };
          group.ids.push(messageId);
          groups.set(key, group);
        }
      }
      let updated = 0;
      try {
        for (const { ids, add, remove } of groups.values()) {
          for (let i = 0; i < ids.length; i += batchSize) {
            const batch = ids.slice(i, i + batchSize);
            await mail.modify(batch, add, remove);
            updated += batch.length;
          }
        }
      } catch {
        return { publication: "incomplete", updated, retry_preview_id: id };
      }
      return { publication: "complete", updated };
    },
  };
}
