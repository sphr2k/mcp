import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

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
  destinations?: Array<{ type?: string; mcp_server_id?: string; worker_id?: string }>;
  policies?: Array<{
    id: string;
    decision?: string;
    include?: Array<{ service_token?: { token_id?: string } }>;
  }>;
};

export interface Cloudflare {
  portal(id: string): PortalRemote | undefined;
  servers(): ServerRemote[];
  accessApplications(): AccessApplication[];
  createServerAccess(server: ServerRemote, policyId: string): void;
  worker(name: string): WorkerRemote | undefined;
  createPortal(payload: Record<string, unknown>): void;
  updatePortal(id: string, payload: Record<string, unknown>): void;
  createServer(payload: Record<string, unknown>): void;
  updateServer(id: string, payload: Record<string, unknown>): void;
  deleteServer(id: string): void;
  syncServer(id: string): { status?: string; tools?: unknown[] };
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
  }): void;
  putWorkerSecret(name: string, key: string, value: string): void;
}

export function parseResult(output: string): any {
  const parsed = JSON.parse(output);
  if (parsed?.success === false) throw new Error(JSON.stringify(parsed.errors || parsed));
  return parsed?.result ?? parsed;
}

/** CLI-based Cloudflare API. Never puts authentication secrets in argv. */
export class CfCli implements Cloudflare {
  constructor(
    readonly projectRoot: string,
    readonly profile = process.env.CF_MCP_PROFILE,
    readonly run: (
      binary: string,
      args: string[],
      options?: { cwd?: string; input?: string },
    ) => string = (binary, args, opts = {}) =>
      execFileSync(binary, args, {
        cwd: opts.cwd,
        input: opts.input,
        encoding: "utf8",
        maxBuffer: 24 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      }),
  ) {}
  private command(binary: string, args: string[], opts?: { cwd?: string; input?: string }): string {
    const bin = resolve(this.projectRoot, "node_modules/.bin", binary);
    return this.run(bin, args, opts);
  }
  private cf(args: string[], body?: Record<string, unknown>): any {
    const argv = [...args];
    if (this.profile) argv.push("--profile", this.profile);
    let temp: string | undefined;
    try {
      if (body) {
        temp = mkdtempSync(join(tmpdir(), "mcp-gateway-cf-"));
        const filename = join(temp, "payload.json");
        writeFileSync(filename, JSON.stringify(body), { mode: 0o600 });
        argv.push("--body", "@" + filename);
      }
      return parseResult(this.command("cf", argv));
    } catch (error: any) {
      // Prevent leaking command body or credentials through untrusted stderr.
      const stderr = error?.stderr?.toString?.() || "";
      throw new Error(
        `Cloudflare command failed (${args.slice(0, 4).join(" ")}): ${stderr.slice(0, 350) || error.message}`,
      );
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  }
  private optional(args: string[]): any | undefined {
    try {
      return this.cf(args);
    } catch (err) {
      if (/404|not found|does not exist|error 10007/i.test(String(err))) return undefined;
      throw err;
    }
  }
  portal(id: string): PortalRemote | undefined {
    return this.optional(["mcp", "portals", "read", id]);
  }
  servers(): ServerRemote[] {
    const s = this.cf(["mcp", "servers", "list", "--per-page", "100"]);
    if (!Array.isArray(s)) throw new Error("Unexpected Cloudflare MCP servers list format");
    return s;
  }
  accessApplications(): AccessApplication[] {
    const all: AccessApplication[] = [];
    for (let page = 1; ; page++) {
      const items = this.cf([
        "zero-trust",
        "access",
        "applications",
        "list",
        "--per-page",
        "100",
        "--page",
        String(page),
      ]);
      if (!Array.isArray(items)) throw new Error("Unexpected Access applications list format");
      all.push(...items);
      if (items.length < 100) return all;
    }
  }
  createServerAccess(server: ServerRemote, policyId: string) {
    this.cf(["zero-trust", "access", "applications", "create"], {
      type: "mcp",
      name: server.name,
      destinations: [{ type: "via_mcp_server_portal", mcp_server_id: server.id }],
      policies: [{ id: policyId, precedence: 1 }],
    });
  }
  worker(name: string): WorkerRemote | undefined {
    // Existing Workers are exposed by the Scripts API; prefer this
    // to the newer unified Workers API for reliable adoption of existing apps.
    const matches = this.cf(["workers", "scripts", "search", "--name", name, "--per-page", "100"]);
    const scripts = Array.isArray(matches)
      ? matches
      : Array.isArray(matches?.scripts)
        ? matches.scripts
        : Array.isArray(matches?.items)
          ? matches.items
          : [];
    const match = scripts.find((w: any) => w.name === name || w.id === name);
    const found = match || this.optional(["workers", "get", name]);
    if (!found) return undefined;
    // Only the actively serving version is authoritative. The newest uploaded
    // version may never have been deployed.
    const list = this.cf(["workers", "deployments", "list", "--worker", name, "--per-page", "1"]);
    const deployment = Array.isArray(list) ? list[0] : list?.deployments?.[0];
    const versions = deployment?.versions;
    if (!versions?.length) return found;
    if (versions.length !== 1 || versions[0].percentage !== 100)
      throw new Error(
        "Multiple active Worker versions for " + name + "; cannot reconcile fingerprint safely",
      );
    const version = this.cf([
      "workers",
      "versions",
      "get",
      versions[0].version_id,
      "--worker-id",
      name,
    ]);
    const binding = version?.bindings?.find((b: any) => b.name === "MCP_DEPLOY_FINGERPRINT");
    if (binding && (binding.type !== "plain_text" || !/^[a-f0-9]{64}$/.test(binding.text || "")))
      throw new Error("Invalid deployed fingerprint binding on " + name);
    return { ...found, fingerprint: binding?.text };
  }
  createPortal(payload: Record<string, unknown>) {
    this.cf(["mcp", "portals", "create"], payload);
  }
  updatePortal(id: string, payload: Record<string, unknown>) {
    this.cf(["mcp", "portals", "update", id], payload);
  }
  createServer(payload: Record<string, unknown>) {
    this.cf(["mcp", "servers", "create"], payload);
  }
  deleteServer(id: string) {
    this.cf(["mcp", "servers", "delete", id, "--force"]);
  }
  updateServer(id: string, payload: Record<string, unknown>) {
    this.cf(["mcp", "servers", "update", id], payload);
  }
  syncServer(id: string) {
    return this.cf(["mcp", "servers", "sync", id]);
  }
  deployWorker({
    root,
    entrypoint,
    name,
    date,
    flags,
    vars,
    services,
    r2,
    prebuilt,
    fingerprint,
  }: {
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
  }) {
    if (prebuilt) {
      this.command(
        "cf",
        [
          "deploy",
          "--prebuilt",
          "--mode",
          "production",
          ...(this.profile ? ["--profile", this.profile] : []),
        ],
        { cwd: root },
      );
      return;
    }
    vars = { ...vars, MCP_DEPLOY_FINGERPRINT: fingerprint };
    const config = {
      name,
      entrypoint: "./" + entrypoint,
      compatibilityDate: date,
      compatibilityFlags: flags,
      workersDev: true,
      observability: { enabled: true },
      ...((vars && Object.keys(vars).length) ||
      (services && Object.keys(services).length) ||
      (r2 && Object.keys(r2).length)
        ? {
            env: {
              ...Object.fromEntries(
                Object.entries(vars ?? {}).map(([name, value]) => [name, { type: "text", value }]),
              ),
              ...Object.fromEntries(
                Object.entries(services ?? {}).map(([name, target]) => [
                  name,
                  { type: "worker", worker: target.worker },
                ]),
              ),
              ...Object.fromEntries(
                Object.entries(r2 ?? {}).map(([name, target]) => [
                  name,
                  { type: "r2", name: target.bucket },
                ]),
              ),
            },
          }
        : {}),
    };
    writeFileSync(
      join(root, "cloudflare.config.ts"),
      `import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: ${JSON.stringify(config)} });\n`,
    );
    writeFileSync(
      join(root, "vite.config.ts"),
      'import { cloudflare } from "@cloudflare/vite-plugin";\nimport { defineConfig } from "vite";\nexport default defineConfig({ plugins: [cloudflare()] });\n',
    );
    this.command("cf", ["deploy", ...(this.profile ? ["--profile", this.profile] : [])], {
      cwd: root,
    });
  }
  putWorkerSecret(name: string, key: string, value: string) {
    this.cf(["workers", "secrets", "bulk", "--worker", name], {
      secrets: { [key]: { type: "secret_text", text: value } },
    });
  }
}
