import CloudflareSDK from "cloudflare";
import { z } from "zod";
import type {
  Cloudflare,
  AccessApplication,
  PortalRemote,
  ServerRemote,
  WorkerRemote,
} from "./cloudflare";
import { CloudflareBuild } from "./cloudflare-build";

const bindingSchema = z.object({ name: z.string(), type: z.string(), text: z.string().optional() });
const bindingListSchema = z.array(bindingSchema);
const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
const accessAppSchema = z.object({
  id: z.string(),
  type: z.string(),
  destinations: z
    .array(
      z.object({
        type: z.string(),
        worker_id: z.string().optional(),
        uri: z.string().optional(),
        overrides: z.array(z.unknown()).optional(),
        mcp_server_id: z.string().optional(),
      }),
    )
    .optional(),
  policies: z
    .array(
      z.object({
        id: z.string(),
        decision: z.string().optional(),
        include: z
          .array(
            z.object({ service_token: z.object({ token_id: z.string().optional() }).optional() }),
          )
          .optional(),
      }),
    )
    .optional(),
});
const deploymentSchema = z.object({
  deployments: z.array(
    z.object({ versions: z.array(z.object({ version_id: z.string(), percentage: z.number() })) }),
  ),
});
async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}

/** SDK-backed control plane. This adapter owns transport, not desired-state logic. */
export class CloudflareApi implements Cloudflare {
  constructor(
    readonly accountId: string,
    readonly client: CloudflareSDK,
    readonly builds: CloudflareBuild,
  ) {}

  private get mcp() {
    return this.client.zeroTrust.access.aiControls.mcp;
  }
  private get applications() {
    return this.client.zeroTrust.access.applications;
  }
  private get scripts() {
    return this.client.workers.scripts;
  }

  async portal(id: string): Promise<PortalRemote | undefined> {
    try {
      const p = await this.mcp.portals.read(id, { account_id: this.accountId });
      return {
        id: p.id,
        name: p.name,
        hostname: p.hostname,
        code_mode: p.code_mode,
        secure_web_gateway: p.secure_web_gateway,
        description: p.description,
        servers: p.servers.map((item) => ({
          ...item,
          server_id: item.server_id,
        })) as PortalRemote["servers"],
      };
    } catch (error) {
      if (error instanceof CloudflareSDK.APIError && error.status === 404) return undefined;
      throw error;
    }
  }

  async servers(): Promise<ServerRemote[]> {
    const items = await collect(
      this.mcp.servers.list({ account_id: this.accountId, per_page: 100 }),
    );
    return items.map(({ id, name, hostname, auth_type, status }) => ({
      id,
      name,
      hostname,
      auth_type,
      status,
    }));
  }

  async accessApplications(): Promise<AccessApplication[]> {
    const items = await collect(
      this.applications.list({ account_id: this.accountId, per_page: 100 }),
    );
    return z.array(accessAppSchema).parse(items);
  }

  async createServerAccess(server: ServerRemote, policyId: string): Promise<void> {
    await this.applications.create({
      account_id: this.accountId,
      type: "mcp",
      name: server.name,
      destinations: [{ type: "via_mcp_server_portal", mcp_server_id: server.id }],
      policies: [{ id: policyId, precedence: 1 }],
    });
  }

  async existingWorker(name: string): Promise<WorkerRemote | undefined> {
    const scripts = await this.scripts.search({ account_id: this.accountId, name, per_page: 100 });
    const script = scripts.find((s) => s.script_name === name);
    return script ? { id: script.id, name: script.script_name } : undefined;
  }

  async worker(name: string): Promise<WorkerRemote | undefined> {
    const scripts = await this.scripts.search({ account_id: this.accountId, name, per_page: 100 });
    const script = scripts.find((s) => s.script_name === name);
    if (!script) return undefined;
    const page = await this.scripts.deployments.list(name, {
      account_id: this.accountId,
      per_page: 1,
    });
    const deployment = deploymentSchema.parse(page.result).deployments[0];
    if (!deployment?.versions?.length) return { id: script.id, name };
    if (deployment.versions.length !== 1 || deployment.versions[0]?.percentage !== 100)
      throw new Error(
        `Multiple active Worker versions for ${name}; cannot reconcile fingerprint safely`,
      );
    const version = await this.scripts.versions.get(deployment.versions[0].version_id, {
      account_id: this.accountId,
      script_name: name,
    });
    const bindings = bindingListSchema.parse(version.resources?.bindings ?? []);
    const binding = bindings.find((b) => b.name === "MCP_DEPLOY_FINGERPRINT");
    if (
      binding &&
      (binding.type !== "plain_text" || !fingerprintSchema.safeParse(binding.text).success)
    )
      throw new Error(`Invalid deployed fingerprint binding on ${name}`);
    return { id: script.id, name, fingerprint: binding?.text };
  }

  async createPortal(payload: Record<string, unknown>): Promise<void> {
    await this.mcp.portals.create({ ...payload, account_id: this.accountId } as Parameters<
      typeof this.mcp.portals.create
    >[0]);
  }
  async updatePortal(id: string, payload: Record<string, unknown>): Promise<void> {
    await this.mcp.portals.update(id, { ...payload, account_id: this.accountId } as Parameters<
      typeof this.mcp.portals.update
    >[1]);
  }
  /** Redact errors: SDK API errors can echo request metadata for credential writes. */
  private async writeServer(operation: string, execute: () => Promise<unknown>): Promise<void> {
    try {
      await execute();
    } catch (error) {
      const status = error instanceof CloudflareSDK.APIError ? error.status : "unknown";
      throw new Error(`Cloudflare MCP server ${operation} failed (${status})`);
    }
  }

  async createServer(payload: Record<string, unknown>): Promise<void> {
    await this.writeServer("create", () =>
      this.mcp.servers.create({ ...payload, account_id: this.accountId } as Parameters<
        typeof this.mcp.servers.create
      >[0]),
    );
  }
  async updateServer(id: string, payload: Record<string, unknown>): Promise<void> {
    await this.writeServer("update", () =>
      this.mcp.servers.update(id, { ...payload, account_id: this.accountId } as Parameters<
        typeof this.mcp.servers.update
      >[1]),
    );
  }
  async deleteServer(id: string): Promise<void> {
    await this.mcp.servers.delete(id, { account_id: this.accountId });
  }
  async syncServer(id: string): Promise<{ status?: string; tools?: unknown[] }> {
    const sync = await this.mcp.servers.sync(id, { account_id: this.accountId });
    if (sync.status !== "ready") return { status: sync.status };
    const updated = await this.mcp.servers.read(id, { account_id: this.accountId });
    return { status: updated.status, tools: updated.tools };
  }
  async deployWorker(args: Parameters<Cloudflare["deployWorker"]>[0]): Promise<void> {
    await this.builds.deployWorker(args);
  }
  async putWorkerSecret(name: string, key: string, value: string): Promise<void> {
    try {
      await this.scripts.secrets.bulkUpdate(name, {
        account_id: this.accountId,
        secrets: { [key]: { name: key, type: "secret_text", text: value } },
      });
    } catch (error) {
      const status = error instanceof CloudflareSDK.APIError ? error.status : "unknown";
      throw new Error(`Cloudflare Worker secret update failed (${status})`);
    }
  }
}
