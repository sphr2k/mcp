import { createGmailClient, type Fetch } from "../gmail";
import type { GFilter, GLabel, Plan } from "./core/plan";
import { isUserLabel } from "./core/util";
import type { ScriptFile } from "./project";
import { RequestError } from "./rules";

export interface Mailbox {
  filters: GFilter[];
  labels: GLabel[];
}

export interface Google {
  readMailbox(): Promise<Mailbox>;
  readScript(): Promise<ScriptFile[]>;
  writeScript(files: ScriptFile[]): Promise<void>;
  createLabel(name: string): Promise<void>;
  createFilter(filter: Omit<GFilter, "id">): Promise<void>;
  deleteFilter(id: string): Promise<void>;
}

export function googleRequest(send: Fetch, token: string) {
  return async (url: string, method = "GET", data?: unknown) => {
    const response = await send(url, {
      method,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (response.status === 401 || response.status === 403) {
      throw new RequestError(
        403,
        "Google denied this operation. Check access and reconnect Gmail Filters if consent changed.",
      );
    }
    if (!response.ok)
      throw new Error("Google API rejected the request (HTTP " + response.status + ").");
    return response;
  };
}

export async function applyPlan(google: Google, plan: Plan) {
  for (const name of [...plan.missingLabels].sort(
    (a, b) => a.split("/").length - b.split("/").length,
  )) {
    await google.createLabel(name);
  }
  if (plan.create.length) {
    const { labels } = await google.readMailbox();
    const ids = new Map(labels.map(({ id, name }) => [name, id]));
    const labelId = (name: string) => {
      const id = ids.get(name);
      if (!id && isUserLabel(name)) throw new Error("Gmail label missing on readback.");
      return id ?? name;
    };
    for (const filter of plan.create) {
      await google.createFilter({
        criteria: filter.criteria,
        action: { addLabelIds: filter.add.map(labelId), removeLabelIds: filter.rem.map(labelId) },
      });
    }
  }
  for (const filter of plan.del) await google.deleteFilter(filter.id);
}

export function googleApi(send: Fetch, token: string, scriptId: string): Google {
  const gmail = createGmailClient(send);
  const labels = "https://gmail.googleapis.com/gmail/v1/users/me/labels";
  const script =
    "https://script.googleapis.com/v1/projects/" + encodeURIComponent(scriptId) + "/content";
  const request = googleRequest(send, token);
  return {
    async readMailbox() {
      const [filters, labelResponse] = await Promise.all([gmail(token, "GET"), request(labels)]);
      const l = (await labelResponse.json()) as { labels?: GLabel[] };
      if (
        !Array.isArray(l.labels) ||
        (filters.filter !== undefined && !Array.isArray(filters.filter))
      ) {
        throw new Error("Invalid Gmail response.");
      }
      return { filters: (filters.filter as GFilter[]) ?? [], labels: l.labels };
    },
    async readScript() {
      const { files } = (await (await request(script)).json()) as { files?: ScriptFile[] };
      if (!Array.isArray(files)) throw new Error("Invalid Apps Script response.");
      return files.map(({ name, type, source }) => ({ name, type, source }));
    },
    async writeScript(files) {
      await request(script, "PUT", { files });
    },
    async createLabel(name) {
      await request(labels, "POST", {
        name,
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      });
    },
    async createFilter(filter) {
      await gmail(token, "POST", undefined, filter);
    },
    async deleteFilter(id) {
      await gmail(token, "DELETE", id);
    },
  };
}
