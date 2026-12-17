import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, dirname, isAbsolute, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { readDopplerSecret } from "./secrets";
import type { Plan, Prepared } from "@sphr2k/clackcli";
import type { BuildTarget, GatewayConfig, WorkerServer, Server } from "./config";
import { workerEndpoint, resolveWithin } from "./config";
import type { Cloudflare, PortalRemote, ServerRemote } from "./cloudflare";
import { prepareSource, type PreparedSource } from "./source";
import { generateAdapter } from "./adapter";
import { workerFingerprint } from "./worker-fingerprint";
import { verifyAdapter } from "./adapter-check";

type Operation =
  | { type: "create-portal" }
  | { type: "update-portal" }
  | { type: "create-server"; server: Server }
  | { type: "replace-server"; server: Server; before: ServerRemote }
  | { type: "create-server-access"; server: Server; policyId: string }
  | { type: "attach-servers" }
  | { type: "deploy-worker"; server: WorkerServer; reason: "new" | "changed" | "replace" }
  | { type: "sync-server"; server: Server };
export interface ReconcileState {
  config: GatewayConfig;
  baseDir: string;
  operations: Operation[];
  sources: Map<string, PreparedSource>;
  existing: Map<string, ServerRemote>;
  portal?: PortalRemote;
  onlyServer?: string;
}
export interface PreparedGateway extends Prepared<ReconcileState> {}
function remoteEndpoint(c: GatewayConfig, s: Server): string {
  return s.deployment === "managed" ? workerEndpoint(c, s) : s.url;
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
export async function prepareGateway(
  c: GatewayConfig,
  baseDir: string,
  cf: Cloudflare,
  forceWorkerIds: ReadonlySet<string> = new Set(),
  replaceServerIds: ReadonlySet<string> = new Set(),
  onlyServer?: string,
  verifyAtApply = false,
): Promise<PreparedGateway> {
  if (onlyServer && !c.servers.some((server) => server.id === onlyServer && server.enabled))
    throw new Error("Unknown or disabled --only-server id: " + onlyServer);
  const sources = new Map<string, PreparedSource>();
  try {
    const [portal, servers, accessApps] = await Promise.all([
      cf.portal(c.portal.id),
      cf.servers(),
      c.portal.serverAccessPolicyId ||
      c.portal.workerAccessApplicationId ||
      c.servers.some((s) => s.enabled && s.auth.type === "access-service-token")
        ? cf.accessApplications()
        : [],
    ]);
    const existing = new Map(servers.map((s) => [s.id, s]));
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
      if (server.deployment === "external" && server.worker) {
        const found = await cf.existingWorker(server.worker.name);
        if (!found?.id)
          throw new Error("Existing Worker " + server.worker.name + " not found for " + server.id);
      }
      // Managed Workers retain the established shared Worker-level Access guard.
      // Externally owned endpoints use a dedicated, hostname/path Access application.
      const upstreamAuth = server.auth;
      if (upstreamAuth.type === "access-service-token" && server.deployment !== "managed") {
        const app = accessApps.find((item) => item.id === upstreamAuth.applicationId);
        const target = new URL(remoteEndpoint(c, server));
        const uri = target.host + target.pathname;
        if (
          !app ||
          app.type !== "self_hosted" ||
          !app.destinations?.some(
            (dest) => dest.type === "public" && dest.uri === uri && !dest.overrides?.length,
          ) ||
          app.policies?.some((policy) => policy.decision === "bypass") ||
          !app.policies?.some(
            (policy) =>
              policy.decision === "non_identity" &&
              policy.include?.some(
                (rule) => rule.service_token?.token_id === upstreamAuth.serviceTokenId,
              ),
          )
        )
          throw new Error(
            "Path-scoped Access Service Auth application missing or invalid for " + server.id,
          );
      }
      if (server.deployment === "managed") {
        const source = prepareSource(server, baseDir);
        sources.set(server.id, source);
        const found = await cf.worker(server.worker.name);
        // A shared self-hosted Access app must guard every managed Worker. Verify
        // both its Worker destination and the exact intended service-token policy.
        const accessApp = accessApps.find((app) => app.id === c.portal.workerAccessApplicationId);
        if (
          !accessApp ||
          accessApp.type !== "self_hosted" ||
          !accessApp.policies?.some(
            (policy) =>
              policy.decision === "non_identity" &&
              policy.include?.some(
                (rule) => rule.service_token?.token_id === c.portal.workerAccessServiceTokenId,
              ),
          )
        )
          throw new Error("Worker Access Service Auth policy missing or invalid for " + server.id);
        if (
          found &&
          (!found.id ||
            !accessApp.destinations?.some(
              (dest) => dest.type === "worker" && dest.worker_id === found.id,
            ))
        )
          throw new Error(
            "Worker " +
              server.worker.name +
              " is not protected by the configured Access application",
          );
        // Configuration and source fingerprint are embedded in the deployed
        // Worker version; local machine state is never authoritative.
        source.fingerprint = workerFingerprint(source.fingerprint, server);
        if (!found) {
          if (upstream && !replacing)
            throw new Error("Worker " + server.worker.name + " missing; explicit repair required");
          operations.push({ type: "deploy-worker", server, reason: "new" });
        } else if (replacing) {
          operations.push({ type: "deploy-worker", server, reason: "replace" });
        } else if (forceWorkerIds.has(server.id) || found.fingerprint !== source.fingerprint) {
          operations.push({ type: "deploy-worker", server, reason: "changed" });
        }
      }

      if (!upstream) operations.push({ type: "create-server", server });
      else if (replacing) {
        operations.push({ type: "replace-server", server, before: upstream });
        if (!operations.some((op) => op.type === "attach-servers"))
          operations.push({ type: "attach-servers" });
      }
      if (
        upstream &&
        ((upstream.status && upstream.status !== "ready") ||
          (verifyAtApply && (server.deployment === "managed" || !!server.worker)))
      )
        operations.push({ type: "sync-server", server });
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
      if (o.type === "sync-server")
        return { description: "Retry MCP capability sync", after: o.server.id };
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
type FrozenModules = { worker: string; tooling: string };

export function prepareBuild(
  server: BuildTarget,
  source: PreparedSource,
  frozenModules?: FrozenModules,
) {
  const root = source.path;
  let entrypoint = server.worker.entrypoint;
  if ("adapter" in server && server.adapter.mode === "codex") {
    if (frozenModules) throw new Error("Frozen Worker builds require a native entrypoint");
    const adapter = generateAdapter(server, root, source.fingerprint, undefined, (candidate) =>
      verifyAdapter(server, root, candidate, source.fingerprint),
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
  // A standalone Worker is a public OAuth server, a public signed endpoint, or has no route
  // at all (internal); none of them gets a controller Access gate.
  if (
    server.auth.type === "oauth" ||
    server.auth.type === "signed" ||
    server.auth.type === "internal"
  )
    return installDependencies(root, entrypoint, frozenModules);
  // Every native entrypoint gets an independent, controller-owned Access gate.
  // Source code from a foreign repository must never be trusted to enforce auth.
  const protectedEntrypoint = "src/__mcp_gateway__/entrypoint.ts";
  const wrapperPath = resolveWithin(root, protectedEntrypoint);
  if (existsSync(wrapperPath)) throw new Error("Reserved Access wrapper path exists");
  mkdirSync(dirname(wrapperPath), { recursive: true });
  let importPath = relative(dirname(wrapperPath), resolveWithin(root, entrypoint)).replaceAll(
    "\\",
    "/",
  );
  if (!importPath.startsWith(".")) importPath = "./" + importPath;
  const durableClasses = [...new Set(server.worker.durableObjects ?? [])];
  writeFileSync(
    wrapperPath,
    `import upstream from ${JSON.stringify(importPath)};\n` +
      (durableClasses.length
        ? `export { ${durableClasses.join(", ")} } from ${JSON.stringify(importPath)};\n`
        : "") +
      `export default { fetch(request: Request, env: unknown, ctx: { access?: unknown }) {\n` +
      `  if (!ctx?.access) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });\n` +
      `  return upstream.fetch(request, env, ctx);\n` +
      `}, ...(typeof upstream.scheduled === "function" ? { scheduled: upstream.scheduled.bind(upstream) } : {}) };\n`,
    { flag: "wx" },
  );
  return installDependencies(root, protectedEntrypoint, frozenModules);
}
function copyFrozenModules(source: string, destination: string) {
  cpSync(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  for (const entry of readdirSync(destination, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const target = readlinkSync(join(entry.parentPath, entry.name));
    if (
      isAbsolute(target) ||
      relative(destination, resolve(entry.parentPath, target)).startsWith("..")
    )
      throw new Error("Frozen Worker dependency links outside the copied module tree");
  }
}

function installDependencies(root: string, entrypoint: string, frozenModules?: FrozenModules) {
  if (frozenModules) {
    const modules = join(root, "node_modules");
    copyFrozenModules(frozenModules.worker, modules);
    const missing = ["cf", "vite", "@cloudflare/vite-plugin", ".bin/vite"].filter(
      (name) => !existsSync(join(modules, name)),
    );
    if (missing.length) {
      const tooling = join(root, ".gateway-build-tools", "node_modules");
      copyFrozenModules(frozenModules.tooling, tooling);
      for (const name of missing) {
        const path = join(modules, name);
        mkdirSync(dirname(path), { recursive: true });
        symlinkSync(relative(dirname(path), join(tooling, name)), path);
      }
    }
    return { root, entrypoint, prebuilt: false };
  }
  // Build from a sanitized source snapshot; dependency lifecycle scripts are forbidden.
  execFileSync("bun", ["install", "--ignore-scripts", "--no-save"], {
    cwd: root,
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
    stdio: "pipe",
  });
  return { root, entrypoint, prebuilt: false };
}
export async function applyGateway(
  state: ReconcileState,
  cf: Cloudflare,
  notify: (s: string) => void = () => {},
  buildWorker: typeof prepareBuild = prepareBuild,
  secretValues: Readonly<Record<string, string | undefined>> = process.env,
  resolveDopplerSecret = readDopplerSecret,
): Promise<{ operations: number; synced: string[] }> {
  const { config: c, operations, sources, existing } = state;
  const workers = new Set<string>();
  const headerValues = new Map<string, string>();
  // Resolve all required secrets before ANY cloud mutation.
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
    if (op.server.auth.type === "header") {
      headerValues.set(op.server.id, resolveDopplerSecret(op.server.auth.doppler));
    }
    if (op.server.auth.type !== "access-service-token") continue;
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
    await cf.deployWorker({
      root: build.root,
      entrypoint: build.entrypoint,
      name: s.worker.name,
      date: s.worker.compatibilityDate,
      flags: s.worker.compatibilityFlags,
      ...(s.worker.vars ? { vars: s.worker.vars } : {}),
      ...(s.worker.services ? { services: s.worker.services } : {}),
      ...(s.worker.r2 ? { r2: s.worker.r2 } : {}),
      ...(build.prebuilt ? { prebuilt: true } : {}),
      fingerprint: sources.get(s.id)!.fingerprint,
    });
    workers.add(s.id);
    if (op.reason === "new" || op.reason === "replace") {
      for (const [name, binding] of Object.entries(s.worker.secrets)) {
        await cf.putWorkerSecret(s.worker.name, name, secretValues[binding.env]!);
      }
    }
  }
  if (operations.some((op) => op.type === "create-portal")) {
    await cf.createPortal(portalPayload(c));
    notify("Created Portal " + c.portal.id);
  }
  for (const op of operations) {
    if (op.type !== "create-server" && op.type !== "replace-server") continue;
    const s = op.server;
    let auth_credentials: string | undefined;
    if (s.auth.type === "bearer") auth_credentials = secretValues[s.auth.tokenEnv];
    if (s.auth.type === "access-service-token") {
      auth_credentials = JSON.stringify({
        headers: {
          "CF-Access-Client-Id": secretValues[s.auth.clientIdEnv],
          "CF-Access-Client-Secret": secretValues[s.auth.clientSecretEnv],
        },
      });
    }
    if (s.auth.type === "header") {
      auth_credentials = JSON.stringify({ headers: { [s.auth.name]: headerValues.get(s.id) } });
    }
    if (
      s.auth.type === "access-service-token" &&
      (!auth_credentials || auth_credentials.length < 32)
    ) {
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
      await cf.deleteServer(s.id);
      await cf.createServer(body);
      const recreated = (await cf.servers()).find((item) => item.id === s.id);
      if (
        !recreated ||
        recreated.hostname !== remoteEndpoint(c, s) ||
        recreated.auth_type !== expectedAuth(s)
      )
        throw new Error(
          "Upstream recreation did not converge for " + s.id + "; rerun apply to recover",
        );
    } else await cf.createServer(body);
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
    const apps = (await cf.accessApplications()).filter(
      (app) =>
        app.type === "mcp" &&
        app.destinations?.some(
          (dest) => dest.type === "via_mcp_server_portal" && dest.mcp_server_id === op.server.id,
        ),
    );
    if (apps.length > 1) throw new Error("Multiple Access applications for " + op.server.id);
    if (!apps.length)
      await cf.createServerAccess(existing.get(op.server.id)!, c.portal.serverAccessPolicyId);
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
    await cf.createServerAccess(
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
    await cf.updatePortal(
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
      .filter(
        (op) =>
          op.type === "create-server" || op.type === "replace-server" || op.type === "sync-server",
      )
      .map((op) => op.server.id),
  ]);
  for (const id of syncIds) {
    const result = await cf.syncServer(id);
    if (result.status !== "ready")
      throw new Error("MCP capability sync failed for " + id + ": " + result.status);
    notify("Ready: " + id + " (" + (result.tools?.length ?? 0) + " tools)");
  }
  return { operations: operations.length, synced: [...syncIds] };
}
