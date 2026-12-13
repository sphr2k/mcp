import type { Firestore } from "@google-cloud/firestore";
import type { ScriptFile } from "./artifact.ts";
import type { Mailbox } from "./google.ts";
import { RequestError, sha } from "./rules.ts";

export interface State {
  head: string;
  gmail: string | null;
  apps_script: string | null;
  scriptHash: string;
  managed: string[];
  pending: string | null;
  lease: { token: string; until: number } | null;
}

export interface Preview {
  base: string;
  revision: string;
  yaml: string;
  artifact: ScriptFile[];
  gmailPlan: { create: string[]; remove: string[]; labels: string[] };
  scriptHash: string;
  expires: number;
  completed: boolean;
}

export interface Store {
  state(): Promise<State>;
  yaml(revision: string): Promise<string>;
  preview(id: string): Promise<Preview | undefined>;
  savePreview(id: string, preview: Preview): Promise<void>;
  acquire(id: string, token: string): Promise<State>;
  begin(id: string, token: string, preview: Preview, backup: Mailbox): Promise<void>;
  verified(id: string, token: string, revision: string, managed: string[]): Promise<void>;
  complete(id: string, token: string, revision: string, digest: string): Promise<void>;
  release(token: string): Promise<void>;
}

export function checkLock(state: State, token: string) {
  if (state.lease?.token !== token || state.lease.until <= Date.now()) {
    throw new RequestError(409, "Publication lock expired. Retry the same preview.");
  }
}

export function firestoreStore(db: Firestore) {
  const root = db.collection("gmailDesiredRules").doc("state");
  const revision = (id: string) => root.collection("revisions").doc(id);
  const draft = (id: string) => root.collection("previews").doc(id);
  const stateOf = (data?: unknown) => {
    if (!data) throw new RequestError(503, "Gmail Desired Rules has not been initialized.");
    return data as State;
  };
  return {
    async init(yaml: string, managed: string[], scriptHash: string) {
      const head = sha(yaml);
      await db.runTransaction(async (tx) => {
        if ((await tx.get(root)).exists)
          throw new Error("Gmail Desired Rules is already initialized.");
        tx.create(revision(head), { yaml });
        tx.create(root, {
          head,
          managed,
          scriptHash,
          gmail: null,
          apps_script: null,
          pending: null,
          lease: null,
        });
      });
      return head;
    },
    async state() {
      return stateOf((await root.get()).data());
    },
    async yaml(id) {
      const data = (await revision(id).get()).data();
      if (typeof data?.yaml !== "string" || sha(data.yaml) !== id) {
        throw new RequestError(503, "Stored YAML checksum mismatch.");
      }
      return data.yaml;
    },
    async preview(id) {
      return (await draft(id).get()).data() as Preview | undefined;
    },
    async savePreview(id, preview) {
      await draft(id).create(preview);
    },
    acquire(id, token) {
      return db.runTransaction(async (tx) => {
        const state = stateOf((await tx.get(root)).data());
        if (state.lease && state.lease.until > Date.now())
          throw new RequestError(409, "A publication is already running.");
        if (state.pending && state.pending !== id)
          throw new RequestError(409, "Finish the pending publication first.");
        const lease = { token, until: Date.now() + 180_000 };
        tx.update(root, { lease });
        return { ...state, lease };
      });
    },
    async begin(id, token, preview, backup) {
      await db.runTransaction(async (tx) => {
        const state = stateOf((await tx.get(root)).data());
        const existing = await tx.get(revision(preview.revision));
        checkLock(state, token);
        if (state.head !== preview.base || state.pending)
          throw new RequestError(409, "The preview is stale.");
        if (!existing.exists) tx.create(revision(preview.revision), { yaml: preview.yaml });
        tx.create(root.collection("gmailBackups").doc(id), { backup });
        tx.update(root, { head: preview.revision, pending: id, gmail: null, apps_script: null });
      });
    },
    async verified(id, token, revision, managed) {
      await db.runTransaction(async (tx) => {
        const state = stateOf((await tx.get(root)).data());
        checkLock(state, token);
        if (state.pending !== id) throw new Error("Unexpected active publication.");
        tx.update(root, { gmail: revision, managed });
      });
    },
    async complete(id, token, revision, digest) {
      await db.runTransaction(async (tx) => {
        const state = stateOf((await tx.get(root)).data());
        checkLock(state, token);
        if (state.pending !== id) throw new Error("Unexpected active publication.");
        tx.update(root, { apps_script: revision, scriptHash: digest, pending: null });
        tx.update(draft(id), { completed: true });
      });
    },
    async release(token) {
      await db.runTransaction(async (tx) => {
        const state = stateOf((await tx.get(root)).data());
        if (state.lease?.token === token) tx.update(root, { lease: null });
      });
    },
  } satisfies Store & {
    init(yaml: string, managed: string[], scriptHash: string): Promise<string>;
  };
}
