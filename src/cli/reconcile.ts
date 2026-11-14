import { randomBytes, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import type { Plan, Prepared } from "@sphr2k/clackcli";
import type { GatewayConfig, WorkerServer, Server } from "./config";
import { workerEndpoint, resolveWithin } from "./config";
import type { Cloudflare, PortalRemote, ServerRemote } from "./cloudflare";
import { prepareSource, type PreparedSource } from "./source";
import { generateAdapter } from "./adapter";
import { verifyAdapter } from "./adapter-check";

type Operation =
  | { type: "create-portal" }
  | { type: "update-portal" }
  | { type: "create-server"; server: Server }
  | { type: "replace-server"; server: Server; before: ServerRemote }
  | { type: "create-server-access"; server: Server; policyId: string }
  | { type: "attach-servers" }
  | { type: "deploy-worker"; server: WorkerServer; reason: "new" | "changed" | "replace" }
  | { type: "adopt-worker"; server: WorkerServer }
  | { type: "provision-secret"; server: WorkerServer };
export interface LocalState {
  version: 1;
  workers: Record<string, string>;
}
export interface ReconcileState {
  config: GatewayConfig;
  baseDir: string;
  operations: Operation[];
  sources: Map<string, PreparedSource>;
  existing: Map<string, ServerRemote>;
  portal?: PortalRemote;
  localState: LocalState;
  localStatePath: string;
  onlyServer?: string;
}
export interface PreparedGateway extends Prepared<ReconcileState> {}
export const emptyState = (): LocalState => ({ version: 1, workers: {} });
export function readState(file: string): LocalState {
  if (!existsSync(file)) return emptyState();
  const json = JSON.parse(readFileSync(file, "utf8"));
  if (json.version !== 1 || !json.workers || typeof json.workers !== "object")
    throw new Error("Invalid local state file");
  return json;
}
function saveState(file: string, state: LocalState) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, file);
}
function remoteEndpoint(c: GatewayConfig, s: Server): string {
  return s.type === "remote" ? s.url : workerEndpoint(c, s);
}
function expectedAuth(s: Server): string {
  return s.auth.type === "none" ? "unauthenticated" : "bearer";
}
function portalPayload(
  c: GatewayConfig,
  old?: PortalRemote,
  members?: NonNullable<PortalRemote["servers"]>,
) {
  return {
    ...(old ? {} : { id: c.portal.id }),
    name: c.portal.name,
    hostname: c.portal.hostname,
    code_mode: c.portal.codeMode,
    secure_web_gateway: c.portal.secureWebGateway,
    ...(old?.description ? { description: old.description } : {}),
    servers: members || old?.servers || [],
  };
}
export function prepareGateway(
  c: GatewayConfig,
  baseDir: string,
  cf: Cloudflare,
  stateFile: string,
  forceWorkerIds: ReadonlySet<string> = new Set(),
  replaceServerIds: ReadonlySet<string> = new Set(),
  onlyServer?: string,
): PreparedGateway {
  if (onlyServer && !c.servers.some((server) => server.id === onlyServer && server.enabled))
    throw new Error("Unknown or disabled --only-server id: " + onlyServer);
  const sources = new Map<string, PreparedSource>();
  try {
    const localState = readState(stateFile);
    const portal = cf.portal(c.portal.id);
    const existing = new Map(cf.servers().map((s) => [s.id, s]));
    const accessApps = c.portal.serverAccessPolicyId ? cf.accessApplications() : [];
    const operations: Operation[] = [];
    if (onlyServer && !portal) throw new Error("--only-server requires an existing Portal");
    if (!portal) operations.push({ type: "create-portal" });
    else if (
      !onlyServer &&
      (portal.hostname !== c.portal.hostname ||
        portal.name !== c.portal.name ||
        portal.code_mode !== c.portal.codeMode ||
        !!portal.secure_web_gateway !== c.portal.secureWebGateway)
    ) {
      operations.push({ type: "update-portal" });
    }
    const members = new Set((portal?.servers || []).map((s) => s.server_id));
    const desired = new Set(
      onlyServer ? [...members, onlyServer] : c.servers.filter((s) => s.enabled).map((s) => s.id),
    );
    const removed = [...members].filter((id) => !desired.has(id));
    if (removed.length) operations.push({ type: "attach-servers" });
    for (const server of c.servers) {
      if (!server.enabled || (onlyServer && server.id !== onlyServer)) continue;
      const upstream = existing.get(server.id);
      const endpoint = remoteEndpoint(c, server);
      const drift =
        !!upstream &&
        (upstream.hostname !== endpoint || upstream.auth_type !== expectedAuth(server));
      const replacing = !!upstream && replaceServerIds.has(server.id);
      if (drift && !replacing) {
        throw new Error(
          "Existing upstream drift for " +
            server.id +
            ": URL/auth type changes require explicit replacement; use --replace-server " +
            server.id,
        );
      }
      if (server.type === "worker") {
        const source = prepareSource(server, baseDir);
        sources.set(server.id, source);
        const found = cf.worker(server.worker.name);
        const previous = localState.workers[server.worker.name];
        // A change of Worker deployment parameters or selected adapter model
        // changes the desired artifact even when the source is unchanged.
        source.fingerprint = createHash("sha256")
          .update(source.fingerprint)
          .update(JSON.stringify({ worker: server.worker, adapter: server.adapter }))
          .digest("hex");
        if (!found) {
          if (upstream && !replacing)
            throw new Error(
              "Worker " +
                server.worker.name +
                " is missing but Portal stores an opaque credential; use explicit repair",
            );
          operations.push({ type: "deploy-worker", server, reason: "new" });
        } else if (replacing) {
          operations.push({ type: "deploy-worker", server, reason: "replace" });
        } else if (forceWorkerIds.has(server.id)) {
          operations.push({ type: "deploy-worker", server, reason: "changed" });
        } else if (!previous) {
          operations.push({ type: "adopt-worker", server });
        } else if (previous !== source.fingerprint) {
          operations.push({ type: "deploy-worker", server, reason: "changed" });
        }
      }
      if (!upstream && server.type === "worker" && cf.worker(server.worker.name)) {
        operations.push({ type: "provision-secret", server });
      }
      if (!upstream) operations.push({ type: "create-server", server });
      else if (replacing) {
        operations.push({ type: "replace-server", server, before: upstream });
        if (!operations.some((op) => op.type === "attach-servers"))
          operations.push({ type: "attach-servers" });
      }
      if (c.portal.serverAccessPolicyId) {
        const apps = accessApps.filter(
          (app) =>
            app.type === "mcp" &&
            app.destinations?.some(
              (destination) =>
                destination.type === "via_mcp_server_portal" &&
                destination.mcp_server_id === server.id,
            ),
        );
        if (apps.length > 1) throw new Error("Multiple Access applications for " + server.id);
        if (!apps.length)
          operations.push({
            type: "create-server-access",
            server,
            policyId: c.portal.serverAccessPolicyId,
          });
        else if (
          !apps[0].policies?.some(
            (policy) => policy.id === c.portal.serverAccessPolicyId && policy.decision === "allow",
          )
        )
          throw new Error(
            "Access policy drift for " + server.id + ": update the existing application explicitly",
          );
      }
      if (!members.has(server.id)) {
        members.add(server.id);
        // Attach as a single portal update after server creation.
        if (!operations.some((op) => op.type === "attach-servers"))
          operations.push({ type: "attach-servers" });
      }
    }
    const changes = operations.map((o) => {
      if (o.type === "create-portal")
        return { description: "Create Cloudflare MCP Portal", after: c.portal.hostname };
      if (o.type === "update-portal")
        return { description: "Update Portal metadata", after: c.portal.hostname };
      if (o.type === "create-server")
        return {
          description: "Register MCP upstream " + o.server.id,
          after: remoteEndpoint(c, o.server),
        };
      if (o.type === "replace-server")
        return {
          description: "Replace MCP upstream " + o.server.id,
          before: o.before.hostname + " (" + o.before.auth_type + ")",
          after: remoteEndpoint(c, o.server) + " (" + expectedAuth(o.server) + ")",
        };
      if (o.type === "create-server-access")
        return { description: "Create MCP server Access application", after: o.server.id };
      if (o.type === "attach-servers")
        return {
          description: "Reconcile Portal member servers",
          ...(removed.length ? { before: "Remove: " + removed.join(", ") } : {}),
        };
      if (o.type === "adopt-worker")
        return {
          description: "Adopt existing Worker without deploying",
          after: o.server.worker.name,
        };
      if (o.type === "provision-secret")
        return { description: "Generate fresh Worker / Portal Bearer pair", after: o.server.id };
      return { description: "Deploy Worker " + o.server.worker.name, after: o.reason };
    });
    const risks = operations
      .filter((o) => o.type === "deploy-worker")
      .map((o) => ({
        description:
          "Cloudflare Worker will publish a new version: " +
          (o as Extract<Operation, { type: "deploy-worker" }>).server.worker.name,
        level: "medium" as "medium" | "high",
      }));
    for (const op of operations) {
      if (op.type === "replace-server")
        risks.push({
          description:
            "Deleting and recreating account-wide upstream " +
            op.server.id +
            " may interrupt all portals using it and discard server settings; recovery may require rerunning apply",
          level: "high",
        });
    }
    const plan: Plan = {
      summary: "Reconcile " + c.portal.hostname + " (" + operations.length + " operations)",
      changes,
      risks,
    };
    return {
      plan,
      state: {
        config: c,
        baseDir,
        operations,
        sources,
        existing,
        portal,
        localState,
        localStatePath: stateFile,
        ...(onlyServer ? { onlyServer } : {}),
      },
      cleanup: () => {
        for (const source of sources.values()) source.cleanup();
      },
    };
  } catch (error) {
    for (const source of sources.values()) source.cleanup();
    throw error;
  }
}
export function prepareBuild(server: WorkerServer, source: PreparedSource) {
  const root = source.path;
  let entrypoint = server.worker.entrypoint;
  if (server.adapter.mode === "codex") {
    const adapter = generateAdapter(server, root, source.fingerprint, undefined, (candidate) =>
      verifyAdapter(server, root, candidate),
    );
    entrypoint = adapter.entrypoint;
    return { root, entrypoint, prebuilt: true };
  }
  if (!existsSync(resolveWithin(root, entrypoint)))
    throw new Error("Build entrypoint missing: " + entrypoint);
  if (!existsSync(join(root, "package.json")))
    throw new Error("Worker project needs package.json: " + server.id);
  const packagePath = join(root, "package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  pkg.devDependencies = {
    ...pkg.devDependencies,
    cf: "1.0.0-beta.26",
    "@cloudflare/vite-plugin": "2.0.0-beta.v.9",
    vite: "8.3.5",
  };
  writeFileSync(packagePath, JSON.stringify(pkg, null, 2));
  // Build from a sanitized source snapshot; dependency lifecycle scripts are forbidden.
  execFileSync("bun", ["install", "--ignore-scripts", "--no-save"], {
    cwd: root,
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
    stdio: "pipe",
  });
  return { root, entrypoint, prebuilt: false };
}
export function applyGateway(
  state: ReconcileState,
  cf: Cloudflare,
  notify: (s: string) => void = () => {},
  buildWorker: typeof prepareBuild = prepareBuild,
  secretValues: Readonly<Record<string, string | undefined>> = process.env,
) {
  const { config: c, operations, sources, existing, localState, localStatePath } = state;
  const workers = new Set<string>();
  const pendingTokens = new Map<string, string>();
  // Validate all required environment secrets before ANY cloud mutation.
  for (const op of operations) {
    if (op.type !== "deploy-worker" || (op.reason !== "new" && op.reason !== "replace")) continue;
    for (const [name, binding] of Object.entries(op.server.worker.secrets)) {
      if (!secretValues[binding.env])
        throw new Error(
          "Missing required environment secret " +
            binding.env +
            " for Worker " +
            op.server.worker.name +
            " binding " +
            name,
        );
    }
  }
  for (const op of operations) {
    if (
      (op.type === "create-server" || op.type === "replace-server") &&
      op.server.auth.type === "bearer"
    ) {
      const token = secretValues[op.server.auth.tokenEnv];
      if (!token || token.length < 32)
        throw new Error("Missing or invalid bearer token for " + op.server.id);
    }
  }
  for (const op of operations) {
    if (op.type !== "create-server" && op.type !== "replace-server") continue;
    if (op.server.type !== "worker" || op.server.auth.type !== "access-service-token") continue;
    const auth = op.server.auth;
    if (!secretValues[auth.clientIdEnv] || !secretValues[auth.clientSecretEnv])
      throw new Error("Missing Access Service Token environment variables for " + op.server.id);
  }
  const builds = new Map<string, ReturnType<typeof prepareBuild>>();
  for (const op of operations) {
    if (op.type === "deploy-worker")
      builds.set(op.server.id, buildWorker(op.server, sources.get(op.server.id)!));
  }
  // Deployment precedes registration so Portal never advertises a nonfunctional endpoint.
  for (const op of operations) {
    if (op.type !== "deploy-worker") continue;
    const s = op.server;
    const build = builds.get(s.id)!;
    notify("Deploying " + s.worker.name);
    cf.deployWorker({
      root: build.root,
      entrypoint: build.entrypoint,
      name: s.worker.name,
      date: s.worker.compatibilityDate,
      flags: s.worker.compatibilityFlags,
      ...(s.worker.vars ? { vars: s.worker.vars } : {}),
      ...(s.worker.services ? { services: s.worker.services } : {}),
      ...(s.worker.r2 ? { r2: s.worker.r2 } : {}),
      ...(build.prebuilt ? { prebuilt: true } : {}),
    });
    workers.add(s.id);
    if (op.reason === "new" || op.reason === "replace") {
      for (const [name, binding] of Object.entries(s.worker.secrets)) {
        if (name === "MCP_UPSTREAM_TOKEN")
          throw new Error(
            "MCP_UPSTREAM_TOKEN is controller-managed and must not be set as a worker.secrets binding",
          );
        cf.putWorkerSecret(s.worker.name, name, secretValues[binding.env]!);
      }
      if (s.auth.type === "generated-bearer") {
        const token = randomBytes(32).toString("hex");
        cf.putWorkerSecret(s.worker.name, "MCP_UPSTREAM_TOKEN", token);
        pendingTokens.set(s.id, token);
      }
    }
    localState.workers[s.worker.name] = sources.get(s.id)!.fingerprint;
    saveState(localStatePath, localState);
  }
  for (const op of operations) {
    if (op.type !== "adopt-worker") continue;
    localState.workers[op.server.worker.name] = sources.get(op.server.id)!.fingerprint;
    saveState(localStatePath, localState);
    notify("Adopted " + op.server.worker.name);
  }
  for (const op of operations) {
    if (op.type !== "provision-secret") continue;
    // Existing worker but no Portal registration: create matching credentials.
    if (pendingTokens.has(op.server.id)) continue;
    if (op.server.auth.type === "generated-bearer") {
      const token = randomBytes(32).toString("hex");
      cf.putWorkerSecret(op.server.worker.name, "MCP_UPSTREAM_TOKEN", token);
      pendingTokens.set(op.server.id, token);
      notify("Generated shared upstream credential for " + op.server.id);
    }
  }
  if (operations.some((op) => op.type === "create-portal")) {
    cf.createPortal(portalPayload(c));
    notify("Created Portal " + c.portal.id);
  }
  for (const op of operations) {
    if (op.type !== "create-server" && op.type !== "replace-server") continue;
    const s = op.server;
    let auth_credentials: string | undefined;
    if (s.auth.type === "bearer") auth_credentials = secretValues[s.auth.tokenEnv];
    if (s.auth.type === "generated-bearer") auth_credentials = pendingTokens.get(s.id);
    if (s.type === "worker" && s.auth.type === "access-service-token") {
      auth_credentials = JSON.stringify({
        headers: {
          "CF-Access-Client-Id": secretValues[s.auth.clientIdEnv],
          "CF-Access-Client-Secret": secretValues[s.auth.clientSecretEnv],
        },
      });
    }
    if (s.auth.type !== "none" && (!auth_credentials || auth_credentials.length < 32)) {
      throw new Error("Missing upstream authentication credentials for " + s.id);
    }
    const body: Record<string, unknown> = {
      id: s.id,
      name: s.name,
      hostname: remoteEndpoint(c, s),
      description: s.description || "",
      auth_type: expectedAuth(s),
      ...(auth_credentials ? { auth_credentials } : {}),
    };
    if (op.type === "replace-server") {
      cf.deleteServer(s.id);
      cf.createServer(body);
      const recreated = cf.servers().find((item) => item.id === s.id);
      if (
        !recreated ||
        recreated.hostname !== remoteEndpoint(c, s) ||
        recreated.auth_type !== expectedAuth(s)
      )
        throw new Error(
          "Upstream recreation did not converge for " + s.id + "; rerun apply to recover",
        );
    } else cf.createServer(body);
    existing.set(s.id, {
      id: s.id,
      name: s.name,
      hostname: remoteEndpoint(c, s),
      auth_type: expectedAuth(s),
    });
    notify((op.type === "replace-server" ? "Replaced " : "Registered ") + s.id);
  }
  for (const op of operations) {
    if (op.type !== "replace-server" || !c.portal.serverAccessPolicyId) continue;
    const apps = cf
      .accessApplications()
      .filter(
        (app) =>
          app.type === "mcp" &&
          app.destinations?.some(
            (dest) => dest.type === "via_mcp_server_portal" && dest.mcp_server_id === op.server.id,
          ),
      );
    if (apps.length > 1) throw new Error("Multiple Access applications for " + op.server.id);
    if (!apps.length)
      cf.createServerAccess(existing.get(op.server.id)!, c.portal.serverAccessPolicyId);
    else if (
      !apps[0].policies?.some(
        (policy) => policy.id === c.portal.serverAccessPolicyId && policy.decision === "allow",
      )
    )
      throw new Error("Access policy drift after replacement for " + op.server.id);
  }
  for (const op of operations) {
    if (op.type !== "create-server-access") continue;
    if (
      operations.some((item) => item.type === "replace-server" && item.server.id === op.server.id)
    )
      continue;
    cf.createServerAccess(
      {
        id: op.server.id,
        name: op.server.name,
        hostname: remoteEndpoint(c, op.server),
        auth_type: expectedAuth(op.server),
      },
      op.policyId,
    );
    notify("Created Access application for " + op.server.id);
  }
  const desired = new Set(
    state.onlyServer
      ? [...(state.portal?.servers || []).map((s) => s.server_id), state.onlyServer]
      : c.servers.filter((s) => s.enabled).map((s) => s.id),
  );
  const attached = (state.portal?.servers || []).filter((s) => desired.has(s.server_id));
  const ids = new Set(attached.map((x) => x.server_id));
  for (const s of c.servers)
    if (s.enabled && (!state.onlyServer || s.id === state.onlyServer) && !ids.has(s.id)) {
      attached.push({ server_id: s.id, on_behalf: false });
      ids.add(s.id);
    }
  if (operations.some((op) => op.type === "update-portal" || op.type === "attach-servers")) {
    cf.updatePortal(
      c.portal.id,
      portalPayload(
        c,
        state.portal || { id: c.portal.id, name: c.portal.name, hostname: c.portal.hostname },
        attached,
      ),
    );
    notify("Updated Portal membership/settings");
  } else if (operations.some((op) => op.type === "create-portal") && attached.length) {
    cf.updatePortal(c.portal.id, portalPayload(c, undefined, attached));
  }
  const syncIds = new Set([
    ...workers,
    ...operations
      .filter((op) => op.type === "create-server" || op.type === "replace-server")
      .map(
        (op) => (op as Extract<Operation, { type: "create-server" | "replace-server" }>).server.id,
      ),
  ]);
  for (const id of syncIds) {
    const result = cf.syncServer(id);
    if (result.status !== "ready")
      throw new Error("MCP capability sync failed for " + id + ": " + result.status);
    notify("Ready: " + id + " (" + (result.tools?.length ?? 0) + " tools)");
  }
  return { operations: operations.length, synced: [...syncIds] };
}
export function rotateGeneratedBearer(c: GatewayConfig, s: Server, cf: Cloudflare) {
  if (s.type !== "worker" || s.auth.type !== "generated-bearer")
    throw new Error("Rotation requires a generated-bearer worker");
  if (!cf.worker(s.worker.name)) throw new Error("Worker not found");
  const remote = cf.servers().find((x) => x.id === s.id);
  if (!remote) throw new Error("Portal upstream not found");
  const token = randomBytes(32).toString("hex");
  // Repeated rotation after a partial failure restores matching credentials.
  cf.putWorkerSecret(s.worker.name, "MCP_UPSTREAM_TOKEN", token);
  cf.updateServer(s.id, { auth_credentials: token });
  const result = cf.syncServer(s.id);
  if (result.status !== "ready")
    throw new Error("Secret rotated but capability sync failed; re-run rotate: " + s.id);
  return { server: s.id, status: "rotated", tools: result.tools?.length ?? 0 };
}
