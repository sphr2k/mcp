import { readFileSync, realpathSync } from "node:fs";
import { resolve, dirname, isAbsolute, relative } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const id = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(32);
const httpsUrl = z
  .string()
  .url()
  .refine((s) => {
    const url = new URL(s);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  }, "Expected an HTTPS endpoint without credentials/fragment");
const nonEmpty = z.string().min(1);
const localSource = z.object({ type: z.literal("local"), path: nonEmpty }).strict();
const gitSource = z
  .object({
    type: z.literal("git"),
    url: httpsUrl,
    ref: z.string().regex(/^[a-f0-9]{40}$/),
    path: z.string().default("."),
  })
  .strict();
const source = z.discriminatedUnion("type", [localSource, gitSource]);
const noneAuth = z.object({ type: z.literal("none") }).strict();
const bearerAuth = z
  .object({ type: z.literal("bearer"), tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) })
  .strict();
const headerAuth = z
  .object({
    type: z.literal("header"),
    name: z.string().regex(/^[A-Za-z0-9-]+$/),
    doppler: z
      .object({
        project: id,
        config: id,
        key: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
      })
      .strict(),
  })
  .strict();
const accessServiceAuth = z
  .object({
    type: z.literal("access-service-token"),
    clientIdEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
    clientSecretEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
    // External endpoints must reference an existing Access Service Auth application.
    applicationId: z.uuid().optional(),
    serviceTokenId: z.uuid().optional(),
  })
  .strict();
const auth = z.discriminatedUnion("type", [noneAuth, bearerAuth, headerAuth, accessServiceAuth]);
const common = z.object({
  id,
  name: nonEmpty,
  description: z.string().optional(),
  enabled: z.boolean().default(true),
  onBehalf: z.literal(false).default(false),
});
const cronExpression = z
  .string()
  .regex(
    /^[0-9A-Za-z*,/?-]+( [0-9A-Za-z*,/?-]+){4}$/,
    "A cron trigger has five space-separated fields",
  );
const workerSettings = z
  .object({
    name: id,
    entrypoint: nonEmpty,
    compatibilityDate: z.string().regex(/^\d{4}-\d\d-\d\d$/),
    compatibilityFlags: z.array(nonEmpty).default(["nodejs_compat"]),
    path: z.string().default("/mcp"),
    // Internal Worker-to-Worker RPC, not an HTTP URL or a secret.
    services: z
      .record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.object({ worker: id }).strict())
      .optional(),
    durableObjects: z.array(z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/)).optional(),
    containers: z
      .record(
        z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
        z
          .object({
            name: id,
            className: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/),
            dockerfile: nonEmpty,
            instanceType: z
              .enum(["basic", "lite", "standard-1", "standard-2", "standard-3", "standard-4"])
              .default("lite"),
          })
          .strict(),
      )
      .optional(),
    r2: z
      .record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.object({ bucket: id }).strict())
      .optional(),
    // Each binding names a KV namespace title that OpenTofu creates and binds.
    kv: z
      .record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.object({ namespace: id }).strict())
      .optional(),
    // Cron triggers, five fields in UTC. OpenTofu applies them to the deployed Worker
    // (cloudflare_workers_cron_trigger); the Worker needs a `scheduled` handler.
    crons: z.array(cronExpression).max(5).optional(),
    vars: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(4096)).optional(),
    // Reference secret values by environment variable, never YAML plaintext.
    secrets: z
      .record(
        z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
        z.object({ env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }).strict(),
      )
      .default({}),
    // Cloudflare workers.dev URL is derived from portal.workersDevSubdomain.
  })
  .strict();
// Deployment lifecycle and upstream authentication are independent concerns.
const external = common
  .extend({
    deployment: z.literal("external"),
    url: httpsUrl,
    transport: z.enum(["streamable-http", "sse"]).default("streamable-http"),
    // Optional identity of a Cloudflare Worker deployed outside this controller.
    worker: z.object({ name: id }).strict().optional(),
    auth,
  })
  .strict()
  .superRefine((server, ctx) => {
    // A mixed HTTP app must use an explicit MCP-only Access path.
    if (
      (server.worker || server.auth.type === "access-service-token") &&
      (new URL(server.url).pathname === "/" || new URL(server.url).search)
    )
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message:
          "An externally owned Access-protected Worker requires a path-scoped HTTPS MCP URL without query",
      });
  });
const worker = common
  .extend({
    deployment: z.literal("managed"),
    source,
    worker: workerSettings,
    adapter: z
      .object({
        mode: z.enum(["native", "codex"]).default("native"),
        model: nonEmpty.optional(),
      })
      .default({ mode: "native" })
      .transform((adapter) => ({
        ...adapter,
        // Native Workers do not run Codex; retain their existing fingerprint.
        model: adapter.model ?? (adapter.mode === "codex" ? "gpt-6.1-terra" : "gpt-6-terra"),
      })),
    auth: accessServiceAuth,
  })
  .strict();
type WorkerSettings = z.infer<typeof workerSettings>;
type Issue = Parameters<Parameters<z.ZodType["superRefine"]>[0]>[1]["addIssue"];

/** Binding and naming rules shared by Portal-managed and standalone Workers. */
function checkWorker(
  worker: WorkerSettings,
  path: (string | number)[],
  workerNames: Set<string>,
  issue: Issue,
) {
  (worker.crons ?? []).forEach((cron, index) => {
    if (worker.crons?.indexOf(cron) !== index)
      issue({ code: "custom", path: [...path, "crons", index], message: "Duplicate cron trigger" });
  });
  if ("MCP_DEPLOY_FINGERPRINT" in worker.secrets)
    issue({
      code: "custom",
      path: [...path, "secrets", "MCP_DEPLOY_FINGERPRINT"],
      message: "MCP_DEPLOY_FINGERPRINT is managed by the controller",
    });
  const serviceBindings = Object.keys(worker.services ?? {});
  const r2Bindings = Object.keys(worker.r2 ?? {});
  const secretBindings = Object.keys(worker.secrets);
  const kvBindings = Object.keys(worker.kv ?? {});
  for (const name of r2Bindings) {
    if (
      name === "MCP_DEPLOY_FINGERPRINT" ||
      serviceBindings.includes(name) ||
      name in (worker.vars ?? {}) ||
      secretBindings.includes(name)
    )
      issue({
        code: "custom",
        path: [...path, "r2", name],
        message: "R2 binding conflicts with an existing binding",
      });
  }
  for (const name of serviceBindings) {
    if (
      name === "MCP_DEPLOY_FINGERPRINT" ||
      name in (worker.vars ?? {}) ||
      secretBindings.includes(name) ||
      r2Bindings.includes(name)
    )
      issue({
        code: "custom",
        path: [...path, "services", name],
        message: "Service binding conflicts with an existing binding",
      });
  }
  for (const name of Object.keys(worker.vars ?? {})) {
    if (name === "MCP_DEPLOY_FINGERPRINT")
      issue({
        code: "custom",
        path: [...path, "vars", name],
        message: "Controller-managed binding",
      });
    if (/(?:SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY)/.test(name) || name in worker.secrets)
      issue({
        code: "custom",
        path: [...path, "vars", name],
        message: "Variable conflicts with a secret binding",
      });
  }
  for (const name of kvBindings) {
    if (
      name === "MCP_DEPLOY_FINGERPRINT" ||
      name in (worker.vars ?? {}) ||
      secretBindings.includes(name) ||
      r2Bindings.includes(name) ||
      serviceBindings.includes(name)
    )
      issue({
        code: "custom",
        path: [...path, "kv", name],
        message: "KV binding conflicts with an existing binding",
      });
  }
  if (workerNames.has(worker.name))
    issue({
      code: "custom",
      path: [...path, "name"],
      message: "Duplicate Worker name",
    });
  workerNames.add(worker.name);
  if (!worker.path.startsWith("/") || worker.path.includes(".."))
    issue({
      code: "custom",
      path: [...path, "path"],
      message: "Expected absolute URL pathname",
    });
}
// A standalone Worker is OpenTofu-deployed but not a Portal upstream and gets no
// controller-owned Access gate. `oauth` makes it its own public MCP server whose code
// owns authorization. `signed` is a public route without Access or OAuth whose code verifies
// a request signature (media URLs). `public` serves content anyone may read. `internal` has
// no route, Access application or OAuth at all: only another Worker's service binding
// reaches it.
const standalone = z
  .object({
    id,
    name: nonEmpty,
    description: z.string().optional(),
    source,
    // A Python Worker builds in place: prepare.sh (if present), pywrangler, Build Output.
    runtime: z.enum(["js", "python"]).default("js"),
    worker: workerSettings,
    auth: z.discriminatedUnion("type", [
      z.object({ type: z.literal("oauth") }).strict(),
      z.object({ type: z.literal("signed") }).strict(),
      z.object({ type: z.literal("public") }).strict(),
      z.object({ type: z.literal("internal") }).strict(),
    ]),
  })
  .strict();
export const schema = z
  .object({
    version: z.literal(2),
    portal: z
      .object({
        id,
        name: nonEmpty,
        hostname: z.string().min(1),
        workersDevSubdomain: nonEmpty,
        codeMode: z.enum(["off", "opt_in", "default_on", "enforced"]).default("opt_in"),
        secureWebGateway: z.boolean().default(false),
        serverAccessPolicyId: z.uuid().optional(),
        workerAccessApplicationId: z.uuid().optional(),
        workerAccessServiceTokenId: z.uuid().optional(),
        oauth: z
          .object({
            provider: z.literal("cloudflare-access"),
            // Client redirect URIs the Portal accepts for dynamic client registration.
            redirectUris: z
              .array(z.url({ protocol: /^https$/ }))
              .refine((uris) => new Set(uris).size === uris.length, "Duplicate redirect URI")
              .default([]),
          })
          .strict()
          .default({ provider: "cloudflare-access", redirectUris: [] }),
      })
      .strict(),
    servers: z.array(z.discriminatedUnion("deployment", [external, worker])),
    workers: z.array(standalone).default([]),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (
      v.servers.some((s) => s.enabled && s.deployment === "managed") &&
      (!v.portal.workerAccessApplicationId || !v.portal.workerAccessServiceTokenId)
    )
      ctx.addIssue({
        code: "custom",
        path: ["portal"],
        message: "Worker Access application and service-token IDs required",
      });
    // The Gateway will not register an unverified Access Service Auth configuration.
    for (const [i, s] of v.servers.entries()) {
      if (
        s.auth.type === "access-service-token" &&
        s.deployment === "external" &&
        (!s.auth.applicationId || !s.auth.serviceTokenId)
      )
        ctx.addIssue({
          code: "custom",
          path: ["servers", i, "auth"],
          message: "External Access Service Auth requires applicationId and serviceTokenId",
        });
      if (s.deployment === "managed" && (s.auth.applicationId || s.auth.serviceTokenId))
        ctx.addIssue({
          code: "custom",
          path: ["servers", i, "auth"],
          message: "Managed Worker Access policy is configured at portal level",
        });
    }
    const ids = new Set<string>();
    const workerNames = new Set<string>();
    for (const [i, s] of v.servers.entries()) {
      if (ids.has(s.id))
        ctx.addIssue({
          code: "custom",
          path: ["servers", i, "id"],
          message: "Duplicate server id",
        });
      ids.add(s.id);
      if (s.deployment === "managed")
        checkWorker(s.worker, ["servers", i, "worker"], workerNames, (i) => ctx.addIssue(i));
    }
    for (const [i, w] of v.workers.entries()) {
      if (ids.has(w.id))
        ctx.addIssue({
          code: "custom",
          path: ["workers", i, "id"],
          message: "Duplicate server id",
        });
      ids.add(w.id);
      checkWorker(w.worker, ["workers", i, "worker"], workerNames, (i) => ctx.addIssue(i));
    }
    // An internal Worker is reachable only through a service binding and is never a
    // Portal upstream, so neither an external server nor a missing binding is allowed.
    const bound = new Set(
      [
        ...v.servers.flatMap((s) => (s.deployment === "managed" ? [s.worker] : [])),
        ...v.workers.map((w) => w.worker),
      ].flatMap((w) => Object.values(w.services ?? {}).map((target) => target.worker)),
    );
    for (const [i, w] of v.workers.entries()) {
      if (w.auth.type !== "internal") continue;
      if (!bound.has(w.worker.name))
        ctx.addIssue({
          code: "custom",
          path: ["workers", i, "worker", "name"],
          message: "Internal Worker must be reached through another Worker's service binding",
        });
      for (const [j, s] of v.servers.entries())
        if (s.deployment === "external" && s.worker?.name === w.worker.name)
          ctx.addIssue({
            code: "custom",
            path: ["servers", j, "worker"],
            message: "Internal Worker cannot be a Portal upstream",
          });
    }
  });
export type GatewayConfig = z.infer<typeof schema>;
export type Server = GatewayConfig["servers"][number];
export type WorkerServer = Extract<Server, { deployment: "managed" }>;
export type ExternalServer = Extract<Server, { deployment: "external" }>;
export type StandaloneWorker = GatewayConfig["workers"][number];
/** Anything OpenTofu builds from a pinned source. */
export type BuildTarget = WorkerServer | StandaloneWorker;

export function loadConfig(file: string): { config: GatewayConfig; baseDir: string } {
  const full = realpathSync(resolve(file));
  const parsed = parse(readFileSync(full, "utf8"), { uniqueKeys: true });
  return { config: schema.parse(parsed), baseDir: dirname(full) };
}
/**
 * OpenTofu settings own the Worker's public surface. An internal Worker must keep its
 * workers.dev subdomain and preview URLs off, or it would gain a public route.
 */
export function assertInternalWorkersPrivate(
  config: GatewayConfig,
  tofuWorkers: Record<string, { subdomain_enabled?: boolean; previews_enabled?: boolean }>,
): void {
  for (const { worker, auth } of config.workers) {
    if (auth.type !== "internal") continue;
    const settings = tofuWorkers[worker.name];
    if (!settings || settings.subdomain_enabled !== false || settings.previews_enabled !== false)
      throw new Error(
        `${worker.name} is internal: tofu/cloudflare.json must set subdomain_enabled and previews_enabled to false`,
      );
  }
}
export function workerEndpoint(config: GatewayConfig, server: WorkerServer): string {
  return `https://${server.worker.name}.${config.portal.workersDevSubdomain}.workers.dev${server.worker.path}`;
}
export function resolveWithin(root: string, subpath: string): string {
  if (isAbsolute(subpath)) throw new Error("Expected relative path: " + subpath);
  const full = resolve(root, subpath);
  const rel = relative(root, full);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Path escapes root: " + subpath);
  return full;
}
