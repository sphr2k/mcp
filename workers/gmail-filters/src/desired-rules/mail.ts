import type { Fetch } from "../gmail";
import type { GLabel } from "./core/plan";
import { googleRequest } from "./google";
import { previewTokens } from "./preview";
import { record, RequestError } from "./rules";

export const batchSize = 1000;
const validId = /^[A-Za-z0-9_-]+$/;
const basicLabels = new Set([
  "INBOX",
  "CATEGORY_PERSONAL",
  "CATEGORY_SOCIAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES",
  "CATEGORY_FORUMS",
]);
const gmail = "https://gmail.googleapis.com/gmail/v1/users/me";

export interface MailApi {
  labels(): Promise<GLabel[]>;
  messages(options: {
    query: string;
    limit: number;
    page?: string;
  }): Promise<{ ids: string[]; next?: string }>;
  message(id: string): Promise<Message>;
  modify(ids: string[], add: string[], remove: string[]): Promise<void>;
}

interface Message {
  id: string;
  threadId: string;
  internalDate: string;
  labelIds?: string[];
  snippet?: string;
  payload?: { headers?: Array<{ name: string; value: string }> };
}

export function mailApi(send: Fetch, token: string): MailApi {
  const request = googleRequest(send, token);
  return {
    async labels() {
      const result = (await (await request(gmail + "/labels")).json()) as { labels?: GLabel[] };
      if (!Array.isArray(result.labels)) throw new Error("Invalid Gmail labels response.");
      return result.labels;
    },
    async messages({ query, limit, page }) {
      const params = new URLSearchParams({
        q: query,
        maxResults: String(limit),
        includeSpamTrash: "false",
        fields: "messages(id),nextPageToken",
      });
      if (page) params.set("pageToken", page);
      const result = (await (await request(gmail + "/messages?" + params)).json()) as {
        messages?: Array<{ id: string }>;
        nextPageToken?: string;
      };
      return { ids: (result.messages ?? []).map(({ id }) => id), next: result.nextPageToken };
    },
    async message(id) {
      if (!validId.test(id)) throw new Error("Invalid Gmail message ID.");
      const fields = "id,threadId,internalDate,labelIds,snippet,payload(headers)";
      return (
        await request(
          gmail + "/messages/" + id + "?format=full&fields=" + encodeURIComponent(fields),
        )
      ).json() as Promise<Message>;
    },
    async modify(ids, add, remove) {
      if (!ids.length || ids.length > batchSize || ids.some((id) => !validId.test(id))) {
        throw new RequestError(400, "Invalid Gmail message batch.");
      }
      await request(gmail + "/messages/batchModify", "POST", {
        ids,
        addLabelIds: add,
        removeLabelIds: remove,
      });
    },
  };
}

export async function inGroups<T, U>(values: T[], size: number, fn: (value: T) => Promise<U>) {
  const output: U[] = [];
  for (let i = 0; i < values.length; i += size) {
    output.push(...(await Promise.all(values.slice(i, i + size).map(fn))));
  }
  return output;
}

interface Cursor {
  query: string;
  page: string;
  expires: number;
}

export function triage(mail: MailApi, tokens: ReturnType<typeof previewTokens<Cursor>>) {
  return {
    async list(input: unknown) {
      if (!record(input)) throw new RequestError(400, "Invalid message list request.");
      const { limit = 25, query, since_cursor: cursor } = input;
      if (
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (query !== undefined && (typeof query !== "string" || query.length > 2000)) ||
        (cursor !== undefined && typeof cursor !== "string")
      ) {
        throw new RequestError(400, "Invalid query, limit or cursor.");
      }
      const previous = cursor ? tokens.open(cursor) : null;
      if (previous && query !== undefined && previous.query !== query) {
        throw new RequestError(409, "The cursor belongs to another Gmail query.");
      }
      const q = previous?.query ?? query ?? "";
      const result = await mail.messages({ query: q, limit, page: previous?.page });
      const messages = await inGroups(result.ids, 8, async (id) => {
        const message = await mail.message(id);
        const header = (name: string) =>
          message.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
        const labelIds = message.labelIds ?? [];
        return {
          id: message.id,
          threadId: message.threadId,
          internalDate: message.internalDate,
          from: header("from"),
          subject: header("subject"),
          labelIds,
          category: labelIds.find((label) => label.startsWith("CATEGORY_")) ?? null,
          snippet: message.snippet?.slice(0, 300) ?? "",
        };
      });
      return {
        messages,
        next_cursor: result.next
          ? tokens.seal({
              query: q,
              page: result.next,
              expires: Date.now() + 30 * 60_000,
            })
          : null,
      };
    },
    async modify(input: unknown) {
      if (
        !record(input) ||
        !Array.isArray(input.ids) ||
        !input.ids.length ||
        input.ids.length > batchSize ||
        input.ids.some((id) => typeof id !== "string" || !validId.test(id))
      ) {
        throw new RequestError(400, "Provide valid Gmail message IDs.");
      }
      const labels = await mail.labels();
      const names = new Map(
        labels
          .filter(({ type }) => type === "user")
          .flatMap(({ name, id }) => [
            [name, id],
            [id, id],
          ]),
      );
      function resolve(value: unknown): string[] {
        if (value === undefined) return [];
        if (
          !Array.isArray(value) ||
          value.length > 50 ||
          value.some((entry) => typeof entry !== "string")
        ) {
          throw new RequestError(400, "Provide an array of label names or IDs.");
        }
        return [
          ...new Set(
            value.map((label: string) => {
              if (basicLabels.has(label)) return label;
              const id = names.get(label);
              if (!id)
                throw new RequestError(
                  400,
                  "Only user labels, Inbox and Gmail categories may be changed.",
                );
              return id;
            }),
          ),
        ];
      }
      const add = resolve(input.add),
        remove = resolve(input.remove);
      if (
        (!add.length && !remove.length) ||
        add.some((id) => remove.includes(id)) ||
        add.filter((id) => id.startsWith("CATEGORY_")).length > 1
      ) {
        throw new RequestError(400, "Provide compatible label additions and removals.");
      }
      const ids = [...new Set(input.ids as string[])];
      await mail.modify(ids, add, remove);
      return { updated: ids.length };
    },
  };
}
