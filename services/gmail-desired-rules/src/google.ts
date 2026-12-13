import type { ScriptFile } from "./artifact.ts";
import type { GFilter, GLabel, Plan } from "./core/plan.ts";
import { isUserLabel } from "./core/util.ts";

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

export async function applyPlan(google: Google, plan: Plan) {
  for (const name of [...plan.missingLabels].sort(
    (a, b) => a.split("/").length - b.split("/").length,
  )) {
    await google.createLabel(name);
  }
  if (plan.create.length) {
    const { labels } = await google.readMailbox();
    const ids = new Map(labels.map(({ id, name }) => [name, id]));
    for (const filter of plan.create) {
      const labelId = (name: string) => {
        const id = ids.get(name);
        if (!id && isUserLabel(name)) throw new Error("Gmail label missing on readback.");
        return id ?? name;
      };
      await google.createFilter({
        criteria: filter.criteria,
        action: {
          addLabelIds: filter.add.map(labelId),
          removeLabelIds: filter.rem.map(labelId),
        },
      });
    }
  }
  for (const filter of plan.del) await google.deleteFilter(filter.id);
}

export function googleApi(options: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  scriptId: string;
  signal: AbortSignal;
}): Google {
  let token: Promise<{ access_token: string }> | undefined;
  async function json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) throw new Error("Google API request failed (" + response.status + ").");
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  async function request<T>(url: string, method = "GET", data?: unknown): Promise<T> {
    token ??= json("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: options.clientId,
        client_secret: options.clientSecret,
        refresh_token: options.refreshToken,
      }),
    });
    const auth = await token;
    if (!auth.access_token) throw new Error("Google OAuth did not return an access token.");
    return json(url, {
      method,
      headers: { authorization: "Bearer " + auth.access_token, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }
  const filters = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters";
  const labels = "https://gmail.googleapis.com/gmail/v1/users/me/labels";
  const script =
    "https://script.googleapis.com/v1/projects/" +
    encodeURIComponent(options.scriptId) +
    "/content";
  return {
    async readMailbox() {
      const [f, l] = await Promise.all([
        request<{ filter?: GFilter[] }>(filters),
        request<{ labels?: GLabel[] }>(labels),
      ]);
      if (!Array.isArray(l.labels) || (f.filter !== undefined && !Array.isArray(f.filter))) {
        throw new Error("Invalid Gmail response.");
      }
      return { filters: f.filter ?? [], labels: l.labels };
    },
    async readScript() {
      const { files } = await request<{ files?: ScriptFile[] }>(script);
      if (!Array.isArray(files)) throw new Error("Invalid Apps Script response.");
      // Strip Google's read-only metadata before persisting a file set.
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
      await request(filters, "POST", filter);
    },
    async deleteFilter(id) {
      await request(filters + "/" + encodeURIComponent(id), "DELETE");
    },
  };
}
