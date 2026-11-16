export type PortalRemote = {
  id: string;
  name: string;
  hostname: string;
  code_mode?: string;
  secure_web_gateway?: boolean;
  description?: string;
  servers?: Array<{ server_id: string; on_behalf?: boolean; [key: string]: unknown }>;
};
export type ServerRemote = {
  id: string;
  name: string;
  hostname: string;
  auth_type: string;
  status?: string;
};
export type WorkerRemote = {
  id?: string;
  name?: string;
  fingerprint?: string;
  [key: string]: unknown;
};
export type AccessApplication = {
  id: string;
  type: string;
  destinations?: Array<{
    type?: string;
    mcp_server_id?: string;
    worker_id?: string;
    uri?: string;
    overrides?: unknown[];
  }>;
  policies?: Array<{
    id: string;
    decision?: string;
    include?: Array<{ service_token?: { token_id?: string } }>;
  }>;
};

export type Awaitable<T> = T | Promise<T>;

export interface Cloudflare {
  portal(id: string): Awaitable<PortalRemote | undefined>;
  servers(): Awaitable<ServerRemote[]>;
  accessApplications(): Awaitable<AccessApplication[]>;
  createServerAccess(server: ServerRemote, policyId: string): Awaitable<void>;
  worker(name: string): Awaitable<WorkerRemote | undefined>;
  existingWorker(name: string): Awaitable<WorkerRemote | undefined>;
  createPortal(payload: Record<string, unknown>): Awaitable<void>;
  updatePortal(id: string, payload: Record<string, unknown>): Awaitable<void>;
  createServer(payload: Record<string, unknown>): Awaitable<void>;
  updateServer(id: string, payload: Record<string, unknown>): Awaitable<void>;
  deleteServer(id: string): Awaitable<void>;
  syncServer(id: string): Awaitable<{ status?: string; tools?: unknown[] }>;
  deployWorker(args: {
    root: string;
    entrypoint: string;
    name: string;
    date: string;
    flags: string[];
    vars?: Record<string, string>;
    services?: Record<string, { worker: string }>;
    r2?: Record<string, { bucket: string }>;
    prebuilt?: boolean;
    fingerprint: string;
  }): Awaitable<void>;
  putWorkerSecret(name: string, key: string, value: string): Awaitable<void>;
}
