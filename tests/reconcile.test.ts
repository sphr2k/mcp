import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, workerEndpoint, resolveWithin } from "../src/cli/config";
import { type Cloudflare, type PortalRemote, type ServerRemote } from "../src/cli/cloudflare";
import { prepareGateway, applyGateway } from "../src/cli/reconcile";
import { validateAdapter, adapterPrompt, generateAdapter } from "../src/cli/adapter";
import { hashSource, prepareSource, ensureGeneratedPath } from "../src/cli/source";
import { planView, resultView, validationView } from "../src/cli/views";
import { checkBuildRequirements, discoverSource, validateDiscovery } from "../src/cli/discovery";
import { ignoreInputWhileWorking, runBackgroundTask } from "../src/cli/background-task";
import { collectWorkerSecrets } from "../src/cli/secrets";
import { PassThrough } from "node:stream";

const savedAccessId = process.env.MCP_ACCESS_CLIENT_ID;
const savedAccessSecret = process.env.MCP_ACCESS_CLIENT_SECRET;
beforeAll(() => {
  process.env.MCP_ACCESS_CLIENT_ID = "test-client-id";
  process.env.MCP_ACCESS_CLIENT_SECRET = "test-client-secret";
});
afterAll(() => {
  if (savedAccessId === undefined) delete process.env.MCP_ACCESS_CLIENT_ID;
  else process.env.MCP_ACCESS_CLIENT_ID = savedAccessId;
  if (savedAccessSecret === undefined) delete process.env.MCP_ACCESS_CLIENT_SECRET;
  else process.env.MCP_ACCESS_CLIENT_SECRET = savedAccessSecret;
});
/** Reconciliation tests model Cloudflare writes, not Bun installs or real deployments. */
const applyTestGateway: typeof applyGateway = (state, cf, notify, build, secrets) =>
  applyGateway(
    state,
    cf,
    notify,
    build ?? (() => ({ root: "/tmp/test", entrypoint: "src/index.ts", prebuilt: false })),
    secrets,
  );

const remote = {
  id: "imtakt",
  name: "imtakt",
  deployment: "external",
  transport: "streamable-http",
  url: "https://endpoint-33.example.invalid/mcp",
  auth: { type: "none" },
  enabled: true,
};
const localWorker = {
  id: "bring",
  name: "Bring!",
  deployment: "managed",
  source: { type: "local", path: "./src-test" },
  worker: { name: "bring-test", entrypoint: "src/index.ts", compatibilityDate: "2026-10-27" },
  auth: {
    type: "access-service-token",
    clientIdEnv: "MCP_ACCESS_CLIENT_ID",
    clientSecretEnv: "MCP_ACCESS_CLIENT_SECRET",
  },
  enabled: true,
};
const config = (servers: any[]) =>
  schema.parse({
    version: 2,
    portal: {
      id: "mcp",
      name: "MCP",
      hostname: "mcp.example.com",
      workersDevSubdomain: "acme",
      codeMode: "opt_in",
      workerAccessApplicationId: "0b693e0c-55f8-56c9-9b0b-db49cc851342",
      workerAccessServiceTokenId: "cbd2beef-e3c3-5a58-9b58-29af5f55ae65",
    },
    servers,
  });
describe("semantic CLI views", () => {
  test("no-op views omit empty sections and duplicate counts", async () => {
    const view = planView({ summary: "Reconcile (0 operations)", changes: [], risks: [] });
    expect(view.summary?.label).toBe("Already up to date");
    expect(view.sections).toEqual([]);
    expect(resultView("Gateway apply", { operations: 0, synced: [] }).sections).toEqual([]);
  });
  test("preserves planned changes and their risk assessments", async () => {
    const view = planView({
      summary: "Deploy",
      changes: [{ description: "Update Worker", before: "old", after: "new" }],
      risks: [{ description: "Publishes", level: "high" }],
    });
    expect(view.sections[0].rows[0].facts).toEqual([
      { label: "before", value: "old" },
      { label: "after", value: "new" },
    ]);
    expect(view.sections[1].rows[0].assessment).toBe("critical");
    expect(
      validationView({
        portal: "example.com",
        servers: [{ id: "x", deployment: "external", enabled: false }],
      }).sections[1].rows[0].state,
    ).toBe("disabled");
  });
});
describe("server Access policies", () => {
  test("plans a missing application, applies it and then converges", async () => {
    const f = fixture();
    const cloud = new Fake();
    const c = config([remote]);
    c.portal.serverAccessPolicyId = "e2444ce3-dfc0-5afb-aa70-3414607b9af2";
    try {
      const prepared = await prepareGateway(c, f.base, cloud);
      expect(
        prepared.plan.changes.some((change) => change.description.includes("Access application")),
      ).toBe(true);
      await applyTestGateway(prepared.state, cloud, () => {});
      expect(cloud.actions).toContain("create-access:imtakt");
      const next = await prepareGateway(c, f.base, cloud);
      expect(next.plan.changes).toEqual([]);
      next.cleanup();
      prepared.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("rejects policy drift on an existing application", async () => {
    const f = fixture();
    const cloud = new Fake();
    const c = config([remote]);
    c.portal.serverAccessPolicyId = "e2444ce3-dfc0-5afb-aa70-3414607b9af2";
    cloud.apps.push({
      id: "app",
      type: "mcp",
      destinations: [{ type: "via_mcp_server_portal", mcp_server_id: "imtakt" }],
      policies: [],
    });
    try {
      await expect(prepareGateway(c, f.base, cloud)).rejects.toThrow("Access policy drift");
    } finally {
      f.cleanup();
    }
  });
});
class Fake implements Cloudflare {
  apps: import("../src/cli/cloudflare").AccessApplication[] = [
    {
      id: "0b693e0c-55f8-56c9-9b0b-db49cc851342",
      type: "self_hosted",
      destinations: [{ type: "worker", worker_id: "bring-test-id" }],
      policies: [
        {
          id: "612eedbc-f0c2-4451-ac9d-7040441464f9",
          decision: "non_identity",
          include: [{ service_token: { token_id: "cbd2beef-e3c3-5a58-9b58-29af5f55ae65" } }],
        },
      ],
    },
  ];
  accessApplications() {
    return this.apps;
  }
  createServerAccess(server: ServerRemote, policyId: string) {
    this.actions.push("create-access:" + server.id);
    this.apps.push({
      id: server.id,
      type: "mcp",
      destinations: [{ type: "via_mcp_server_portal", mcp_server_id: server.id }],
      policies: [{ id: policyId, decision: "allow" }],
    });
  }
  portalValue: PortalRemote | undefined = {
    id: "mcp",
    name: "MCP",
    hostname: "mcp.example.com",
    code_mode: "opt_in",
    servers: [],
    secure_web_gateway: false,
  };
  upstreams: ServerRemote[] = [];
  workers = new Set<string>();
  fingerprints = new Map<string, string>();
  credentials = new Map<string, string>();
  actions: string[] = [];
  portal() {
    return this.portalValue;
  }
  servers() {
    return this.upstreams;
  }
  existingWorker(name: string) {
    return this.workers.has(name) ? { id: name + "-id", name } : undefined;
  }
  worker(name: string) {
    return this.workers.has(name)
      ? { name, id: name + "-id", fingerprint: this.fingerprints.get(name) }
      : undefined;
  }
  createPortal(payload: any) {
    this.actions.push("create-portal");
    this.portalValue = { ...payload, servers: [] };
  }
  updatePortal(id: string, payload: any) {
    this.actions.push("update-portal");
    this.portalValue = { ...payload, id };
  }
  createServer(payload: any) {
    this.actions.push("create-server:" + payload.id);
    this.upstreams.push({
      id: payload.id,
      name: payload.name,
      hostname: payload.hostname,
      auth_type: payload.auth_type,
    });
    if (payload.auth_credentials)
      this.credentials.set("portal:" + payload.id, payload.auth_credentials);
  }
  deleteServer(id: string) {
    this.actions.push("delete-server:" + id);
    this.upstreams = this.upstreams.filter((s) => s.id !== id);
  }
  updateServer(id: string, payload: any) {
    this.actions.push("update-server");
    if (payload.auth_credentials) this.credentials.set("portal:" + id, payload.auth_credentials);
    const upstream = this.upstreams.find((s) => s.id === id);
    if (upstream)
      Object.assign(upstream, {
        ...(payload.hostname ? { hostname: payload.hostname } : {}),
        ...(payload.auth_type ? { auth_type: payload.auth_type } : {}),
      });
  }
  syncServer(id: string) {
    this.actions.push("sync:" + id);
    return { status: "ready", tools: [{ name: "foo" }] };
  }
  deployWorker(args: any) {
    this.actions.push("deploy:" + args.name);
    this.workers.add(args.name);
    this.fingerprints.set(args.name, args.fingerprint);
  }
  putWorkerSecret(name: string, key: string, value: string) {
    this.actions.push("secret:" + name);
    this.credentials.set("worker:" + name, value);
  }
}
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "mcp-cli-test-"));
  mkdirSync(join(base, "src-test", "src"), { recursive: true });
  writeFileSync(
    join(base, "src-test", "src", "index.ts"),
    "export default {fetch(){return new Response('OK')}}",
  );
  writeFileSync(
    join(base, "src-test", "package.json"),
    '{"type":"module","private":true,"dependencies":{}}',
  );
  return {
    base,
    state: join(base, ".state", "state.json"),
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}
describe("configuration and sources", () => {
  test("input typed during background work is not used by the next prompt", async () => {
    const input = new PassThrough();
    let finish!: () => void;
    const work = ignoreInputWhileWorking(
      input,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    input.write("\u001b[B\r");
    await new Promise((resolve) => setImmediate(resolve));
    finish();
    await work;
    expect(input.read()).toBeNull();
    input.write("y\r");
    expect(input.read()?.toString()).toBe("y\r");
    input.destroy();
  });
  test("background work leaves the interactive event loop responsive", async () => {
    const f = fixture();
    try {
      const script = join(f.base, "background.ts");
      writeFileSync(
        script,
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); console.log(JSON.stringify({value: "done"}));',
      );
      let ticks = 0;
      const timer = setInterval(() => ticks++, 20);
      try {
        expect(
          await runBackgroundTask<string>({ type: "scan", url: "https://example.com" }, script),
        ).toBe("done");
      } finally {
        clearInterval(timer);
      }
      expect(ticks).toBeGreaterThan(0);
      writeFileSync(script, 'console.error("verification failed"); process.exitCode = 1;');
      await expect(
        runBackgroundTask({ type: "scan", url: "https://example.com" }, script),
      ).rejects.toThrow("verification failed");
    } finally {
      f.cleanup();
    }
  });
  test("discovery rejects invalid contracts and retries with validation feedback", async () => {
    const f = fixture();
    try {
      const root = join(f.base, "src-test");
      let calls = 0;
      let retryPrompt = "";
      const result = discoverSource(root, "test-model", (args, options) => {
        calls++;
        expect(args).toContain("--skip-git-repo-check");
        expect(args).toContain("read-only");
        const schema = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.secrets.items.type).toBe("string");
        const file = args[args.indexOf("--output-last-message") + 1];
        if (calls === 1)
          writeFileSync(
            file,
            JSON.stringify({
              name: "Example",
              entrypoint: "../escape",
              adapter: "native",
              secrets: [],
              settings: [],
              notes: "test",
              questions: [],
            }),
          );
        else {
          retryPrompt = options.input;
          writeFileSync(
            file,
            JSON.stringify({
              name: "Example",
              entrypoint: "src/index.ts",
              adapter: "native",
              secrets: ["API_TOKEN"],
              settings: [],
              notes: "Worker entrypoint found",
              questions: [],
            }),
          );
        }
      });
      expect(calls).toBe(2);
      expect(retryPrompt).toContain("previous response was rejected");
      expect(result.secrets).toEqual(["API_TOKEN"]);
      expect(() => validateDiscovery({ ...result, unexpected: true }, root)).toThrow();
      expect(() => validateDiscovery({ ...result, entrypoint: "missing.ts" }, root)).toThrow();
      expect(() =>
        validateDiscovery({ ...result, adapter: "codex", entrypoint: "" }, root),
      ).toThrow();
      expect(() =>
        validateDiscovery({ ...result, adapter: "codex", entrypoint: "src" }, root),
      ).toThrow();
      expect(validateDiscovery({ ...result, adapter: "codex" }, root).entrypoint).toBe(
        "src/index.ts",
      );
      expect(() =>
        validateDiscovery({ ...result, secrets: ["MCP_DEPLOY_FINGERPRINT"] }, root),
      ).toThrow();
      const settings = [
        {
          name: "READ_ONLY",
          description: "Restrict writes",
          kind: "choice",
          options: ["true", "false"],
        },
        { name: "BASE_URL", description: "Optional endpoint", kind: "url", options: [] },
        { name: "REGION", description: "Optional region", kind: "text", options: [] },
      ];
      expect(JSON.stringify(validateDiscovery({ ...result, settings }, root).settings)).toBe(
        JSON.stringify(settings),
      );
      expect(() =>
        validateDiscovery({ ...result, settings: [{ ...settings[1], options: ["a", "b"] }] }, root),
      ).toThrow();
      expect(() =>
        validateDiscovery({ ...result, settings: [{ ...settings[0], options: ["true"] }] }, root),
      ).toThrow();
      expect(() =>
        validateDiscovery({ ...result, settings: [{ ...settings[1], name: "API_TOKEN" }] }, root),
      ).toThrow();
      expect(() =>
        validateDiscovery(
          {
            ...result,
            questions: [
              { question: "Mode?", reason: "Needed", options: ["Read only", "Read only"] },
            ],
          },
          root,
        ),
      ).toThrow("distinct");
      let prompt = "";
      discoverSource(
        root,
        "test-model",
        (args, options) => {
          prompt = options.input;
          writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify(result));
        },
        [{ question: "Mode?", answer: "Read only" }],
      );
      expect(prompt).toContain('"answer":"Read only"');
      expect(checkBuildRequirements(result, f.base).adapter).toBe("unsupported");
      let attempts = 0;
      expect(() =>
        discoverSource(root, "test-model", (args) => {
          attempts++;
          writeFileSync(args[args.indexOf("--output-last-message") + 1], "{}");
        }),
      ).toThrow("after 3 attempts");
      expect(attempts).toBe(3);
    } finally {
      f.cleanup();
    }
  });
  test("adapter generation retries invalid output and stops on unsupported", async () => {
    const f = fixture();
    try {
      const root = join(f.base, "src-test");
      const server = config([localWorker]).servers[0] as any;
      let calls = 0;
      let feedback = "";
      const generated = generateAdapter(server, root, "abc", (args, options) => {
        calls++;
        expect(args).toContain("--skip-git-repo-check");
        expect(args).toContain("read-only");
        const schema = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
        expect(schema.properties.dependencies.type).toBe("array");
        expect(schema.properties.dependencies.items.additionalProperties).toBe(false);
        const out = args[args.indexOf("--output-last-message") + 1];
        if (calls === 1)
          writeFileSync(
            out,
            JSON.stringify({
              contractVersion: 1,
              status: "ready",
              reason: "",
              entrypoint: "src/__mcp_adapter__/main.ts",
              files: [],
              dependencies: [],
              reference: { module: "", factory: "", sdk: "none", argumentsJson: "" },
              smoke: {
                tool: "",
                argumentsJson: "",
                expectedText: "",
                expectedTools: [],
                responses: [],
              },
            }),
          );
        else {
          feedback = options.input;
          writeFileSync(
            out,
            JSON.stringify({
              contractVersion: 1,
              status: "ready",
              reason: "",
              entrypoint: "src/__mcp_adapter__/main.ts",
              files: [{ path: "src/__mcp_adapter__/main.ts", content: "export default {}" }],
              dependencies: [{ name: "agents", version: "0.32.0" }],
              reference: {
                module: "src/index.ts",
                factory: "createServer",
                sdk: "v1",
                argumentsJson: "[]",
              },
              smoke: {
                tool: "ping",
                argumentsJson: "{}",
                expectedText: "pong",
                expectedTools: ["ping"],
                responses: [],
              },
            }),
          );
        }
      });
      expect(calls).toBe(2);
      expect(feedback).toContain("previous response was rejected");
      expect(generated.status).toBe("ready");
      expect(generated.dependencies).toEqual({ agents: "0.32.0" });
      let verifyCalls = 0;
      let verificationFeedback = "";
      generateAdapter(
        server,
        root,
        "abc",
        (args, options) => {
          verificationFeedback = options.input;
          writeFileSync(
            args[args.indexOf("--output-last-message") + 1],
            JSON.stringify({
              contractVersion: 1,
              status: "ready",
              reason: "",
              entrypoint: "src/__mcp_adapter__/retry.ts",
              files: [{ path: "src/__mcp_adapter__/retry.ts", content: "export default {}" }],
              dependencies: [],
              reference: {
                module: "src/index.ts",
                factory: "createServer",
                sdk: "v1",
                argumentsJson: "[]",
              },
              smoke: {
                tool: "ping",
                argumentsJson: "{}",
                expectedText: "pong",
                expectedTools: ["ping"],
                responses: [],
              },
            }),
          );
        },
        () => {
          if (++verifyCalls === 1) throw new Error("simulated runtime failure");
        },
      );
      expect(verifyCalls).toBe(2);
      expect(verificationFeedback).toContain("simulated runtime failure");
      calls = 0;
      expect(() =>
        generateAdapter(server, root, "abc", (args) => {
          calls++;
          writeFileSync(
            args[args.indexOf("--output-last-message") + 1],
            JSON.stringify({
              contractVersion: 1,
              status: "unsupported",
              reason: "Native addon",
              entrypoint: "",
              files: [],
              dependencies: [],
              reference: { module: "", factory: "", sdk: "none", argumentsJson: "" },
              smoke: {
                tool: "",
                argumentsJson: "",
                expectedText: "",
                expectedTools: [],
                responses: [],
              },
            }),
          );
        }),
      ).toThrow("Adapter unsupported");
      expect(calls).toBe(1);
    } finally {
      f.cleanup();
    }
  });
  test("local Worker fingerprints are isolated to their own source directory", async () => {
    const f = fixture();
    try {
      const server = config([localWorker]).servers[0] as any;
      const fingerprint = () => {
        const source = prepareSource(server, f.base);
        try {
          return source.fingerprint;
        } finally {
          source.cleanup();
        }
      };
      const initial = fingerprint();
      writeFileSync(join(f.base, "gateway-tooling.ts"), "changed");
      expect(fingerprint()).toBe(initial);
      writeFileSync(
        join(f.base, "src-test", "src", "index.ts"),
        "export default {fetch(){return new Response('changed')}}",
      );
      expect(fingerprint()).not.toBe(initial);
    } finally {
      f.cleanup();
    }
  });
  test("worker fingerprint detects package metadata and dependency changes", async () => {
    const f = fixture();
    try {
      const root = join(f.base, "src-test");
      const file = join(root, "package.json");
      writeFileSync(
        file,
        JSON.stringify({
          dependencies: { example: "1.0.0" },
          scripts: { check: "tsc" },
          packageManager: "bun@1.3.14",
        }),
      );
      const original = hashSource(root);
      writeFileSync(
        file,
        JSON.stringify({
          dependencies: { example: "1.0.0" },
          scripts: { check: "bun check" },
          packageManager: "bun@1.4.3",
        }),
      );
      expect(hashSource(root)).not.toBe(original);
      writeFileSync(file, JSON.stringify({ dependencies: { example: "2.0.0" } }));
      expect(hashSource(root)).not.toBe(original);
    } finally {
      f.cleanup();
    }
  });
  test("typed remote and local Worker endpoints", async () => {
    const c = config([remote, localWorker]);
    expect(c.servers).toHaveLength(2);
    expect(workerEndpoint(c, c.servers[1] as any)).toBe("https://bring-test.acme.workers.dev/mcp");
    expect(() => config([{ ...remote, url: "http://bad/mcp" }])).toThrow();
    expect(() => config([{ ...remote, auth: { type: "generated-bearer" } }])).toThrow();
    expect(() => config([remote, remote])).toThrow();
    const configured = config([
      { ...localWorker, worker: { ...localWorker.worker, vars: { READ_ONLY: "true" } } },
    ]);
    expect((configured.servers[0] as any).worker.vars).toEqual({ READ_ONLY: "true" });
    expect(() =>
      config([
        { ...localWorker, worker: { ...localWorker.worker, vars: { API_KEY: "not-a-secret" } } },
      ]),
    ).toThrow();
    expect(() =>
      config([
        {
          ...localWorker,
          worker: {
            ...localWorker.worker,
            vars: { READ_ONLY: "true" },
            secrets: { READ_ONLY: { env: "TEST_ENV" } },
          },
        },
      ]),
    ).toThrow();
    expect(
      (config([{ ...localWorker, adapter: { mode: "codex" } }]).servers[0] as any).adapter.model,
    ).toBe("gpt-6.1-terra");
  });
  test("generated paths cannot traverse or overwrite other source files", async () => {
    expect(() => ensureGeneratedPath("/tmp/repo", "src/__mcp_adapter__/../../escape.ts")).toThrow();
    expect(() => ensureGeneratedPath("/tmp/repo", "src/index.ts")).toThrow();
    expect(() => resolveWithin("/tmp/repo", "../esc")).toThrow();
  });
  test("model contract strictly validates files and package versions", async () => {
    const f = fixture();
    const root = join(f.base, "src-test");
    try {
      const output = {
        contractVersion: 1,
        status: "ready",
        reason: "",
        entrypoint: "src/__mcp_adapter__/main.ts",
        files: [{ path: "src/__mcp_adapter__/main.ts", content: "export default {}" }],
        dependencies: { agents: "0.32.0" },
        reference: {
          module: "src/index.ts",
          factory: "createServer",
          sdk: "v1",
          argumentsJson: "[]",
        },
        smoke: {
          tool: "ping",
          argumentsJson: "{}",
          expectedText: "pong",
          expectedTools: ["ping"],
          responses: [],
        },
      };
      expect(validateAdapter(output, root).files).toHaveLength(1);
      expect(() => validateAdapter({ ...output, foo: 123 }, root)).toThrow();
      expect(() =>
        validateAdapter(
          { ...output, files: [{ path: "src/__mcp_adapter__/main.ts", content: "eval('x')" }] },
          root,
        ),
      ).toThrow();
      expect(() =>
        validateAdapter({ ...output, dependencies: { evil: "https://example.com" } }, root),
      ).toThrow();
      expect(() =>
        validateAdapter({ ...output, dependencies: { agents: "^0.32.0" } }, root),
      ).toThrow();
      expect(adapterPrompt(config([localWorker]).servers[0] as any, "abc")).toContain(
        "Do not read or write secrets",
      );
      expect(() =>
        validateAdapter(
          {
            contractVersion: 1,
            status: "unsupported",
            reason: "Native addon",
            entrypoint: "",
            files: [],
            dependencies: {},
            reference: { module: "", factory: "", sdk: "none", argumentsJson: "" },
            smoke: {
              tool: "",
              argumentsJson: "",
              expectedText: "",
              expectedTools: [],
              responses: [],
            },
          },
          root,
        ),
      ).toThrow("Adapter unsupported");
    } finally {
      f.cleanup();
    }
  });
});
describe("external Worker deployment and independent upstream auth", () => {
  const clientId = "MCP_ACCESS_CLIENT_ID";
  const clientSecret = "MCP_ACCESS_CLIENT_SECRET";
  const external = {
    id: "flareding",
    name: "Flareding",
    deployment: "external",
    worker: { name: "flareding-staging" },
    url: "https://bookmarks.example.com/mcp",
    auth: {
      type: "access-service-token",
      clientIdEnv: clientId,
      clientSecretEnv: clientSecret,
      applicationId: "a657831b-0cbe-47e4-b17a-967d725defa1",
      serviceTokenId: "056a8ce3-f521-40ce-9e12-604dcf52edb2",
    },
    enabled: true,
  };
  const provisioned = () => {
    const cloud = new Fake();
    cloud.workers.add("flareding-staging");
    cloud.apps.push({
      id: external.auth.applicationId,
      type: "self_hosted",
      destinations: [{ type: "public", uri: "bookmarks.example.com/mcp" }],
      policies: [
        {
          id: "a61c6b9a-9adf-4bd4-81e8-86e75ec89c6a",
          decision: "non_identity",
          include: [{ service_token: { token_id: external.auth.serviceTokenId } }],
        },
      ],
    });
    return cloud;
  };

  test("schema requires explicit deployment lifecycle and independent auth", () => {
    const c = config([external, localWorker, remote]);
    expect(c.servers.map((server) => server.deployment)).toEqual([
      "external",
      "managed",
      "external",
    ]);
    expect(c.servers[0]?.deployment).toBe("external");
    expect(c.servers[1]?.deployment).toBe("managed");
    expect(() => schema.parse({ version: 1, portal: c.portal, servers: c.servers })).toThrow();
    expect(() => config([{ ...localWorker, deployment: undefined }])).toThrow();
    expect(() => config([{ ...localWorker, auth: external.auth }])).toThrow();
    expect(() =>
      config([{ ...external, auth: { ...external.auth, applicationId: undefined } }]),
    ).toThrow();
    expect(() => config([{ ...external, url: "http://bookmarks.example.com/mcp" }])).toThrow();
    expect(() => config([{ ...external, url: "https://bookmarks.example.com" }])).toThrow();
    expect(() =>
      config([{ ...external, url: "https://bookmarks.example.com/mcp?token=x" }]),
    ).toThrow();
    expect(() => config([{ ...external, source: { type: "local", path: "." } }])).toThrow();
    expect(
      config([{ ...external, auth: { type: "bearer", tokenEnv: "BOOKMARK_TOKEN" } }]).servers[0]
        ?.auth.type,
    ).toBe("bearer");
    expect(config([{ ...external, auth: { type: "none" } }]).servers[0]?.auth.type).toBe("none");
    expect(config([{ ...remote, auth: external.auth }]).servers[0]?.auth.type).toBe(
      "access-service-token",
    );
  });

  test("registers and synchronizes but never modifies an externally owned Worker", async () => {
    const f = fixture();
    const cloud = provisioned();
    try {
      const c = config([external]);
      const p = await prepareGateway(c, f.base, cloud);
      expect(p.plan.changes.map((x) => x.description)).toContain("Register MCP upstream flareding");
      expect(p.plan.changes.some((x) => x.description.includes("Deploy"))).toBe(false);
      expect(p.state.sources.size).toBe(0);
      const result = await applyTestGateway(p.state, cloud, () => {}, undefined, {
        [clientId]: "test-client-id",
        [clientSecret]: "test-client-secret",
      });
      expect(result.synced).toEqual(["flareding"]);
      expect(cloud.actions).toContain("create-server:flareding");
      expect(cloud.actions).toContain("sync:flareding");
      expect(
        cloud.actions.some(
          (action) => action.startsWith("deploy:") || action.startsWith("secret:"),
        ),
      ).toBe(false);
      expect(JSON.parse(cloud.credentials.get("portal:flareding")!)).toEqual({
        headers: {
          "CF-Access-Client-Id": "test-client-id",
          "CF-Access-Client-Secret": "test-client-secret",
        },
      });
      p.cleanup();
      const next = await prepareGateway(c, f.base, cloud);
      expect(next.plan.changes).toEqual([]);
      next.cleanup();
      const verify = await prepareGateway(c, f.base, cloud, new Set(), new Set(), undefined, true);
      expect(verify.plan.changes.map((x) => x.description)).toContain("Retry MCP capability sync");
      verify.cleanup();
    } finally {
      f.cleanup();
    }
  });

  test("fails closed before cloud mutation on missing credentials", async () => {
    const f = fixture();
    const cloud = provisioned();
    try {
      const p = await prepareGateway(config([external]), f.base, cloud);
      await expect(applyTestGateway(p.state, cloud, () => {}, undefined, {})).rejects.toThrow(
        "Missing Access Service Token",
      );
      expect(cloud.actions).toEqual([]);
      p.cleanup();
    } finally {
      f.cleanup();
    }
  });

  test("rejects absent Worker, wrong path, token, app, or bypass policy", async () => {
    const f = fixture();
    try {
      const missing = provisioned();
      missing.workers.clear();
      await expect(prepareGateway(config([external]), f.base, missing)).rejects.toThrow(
        "not found",
      );
      for (const mutate of [
        (cloud: Fake) => {
          cloud.apps = cloud.apps.filter((app) => app.id !== external.auth.applicationId);
        },
        (cloud: Fake) => {
          cloud.apps[1]!.destinations![0]!.uri = "bookmarks.example.com/api";
        },
        (cloud: Fake) => {
          cloud.apps[1]!.policies![0]!.include![0]!.service_token!.token_id = "different";
        },
        (cloud: Fake) => {
          cloud.apps[1]!.policies!.push({ id: "bypass", decision: "bypass" });
        },
        (cloud: Fake) => {
          cloud.apps[1]!.type = "mcp";
        },
        (cloud: Fake) => {
          cloud.apps[1]!.destinations![0]!.overrides = [{}];
        },
      ]) {
        const cloud = provisioned();
        mutate(cloud);
        await expect(prepareGateway(config([external]), f.base, cloud)).rejects.toThrow(
          "Access Service Auth",
        );
      }
    } finally {
      f.cleanup();
    }
  });

  test("external Worker bearer and public remotes keep independent authentication", async () => {
    const f = fixture();
    const cloud = new Fake();
    cloud.workers.add("flareding-staging");
    try {
      const c = config([
        { ...external, auth: { type: "bearer", tokenEnv: "BOOKMARK_TOKEN" } },
        remote,
      ]);
      const p = await prepareGateway(c, f.base, cloud);
      await applyTestGateway(p.state, cloud, () => {}, undefined, {
        BOOKMARK_TOKEN: "a".repeat(40),
      });
      expect(cloud.credentials.get("portal:flareding")).toBe("a".repeat(40));
      expect(cloud.actions.some((action) => action.startsWith("deploy:"))).toBe(false);
      p.cleanup();
    } finally {
      f.cleanup();
    }
  });
});

describe("safe reconciliation", () => {
  test("collects missing secrets only for new Workers and reuses environment values", async () => {
    const f = fixture();
    const cloud = new Fake();
    const server = {
      ...localWorker,
      worker: {
        ...localWorker.worker,
        secrets: {
          FIRST: { env: "TEST_FIRST" },
          SECOND: { env: "TEST_SECOND" },
          THIRD: { env: "TEST_SECOND" },
        },
      },
    };
    try {
      const p = await prepareGateway(config([server]), f.base, cloud);
      await expect(collectWorkerSecrets(p.state, {})).rejects.toThrow(
        "Missing required environment secret TEST_FIRST",
      );
      const asked: string[] = [];
      const values = await collectWorkerSecrets(
        p.state,
        { TEST_FIRST: "from-env" },
        async (env) => {
          asked.push(env);
          return "from-prompt";
        },
      );
      expect(asked).toEqual(["TEST_SECOND"]);
      expect(values).toEqual({ TEST_FIRST: "from-env", TEST_SECOND: "from-prompt" });
      const written: Record<string, string> = {};
      const originalPut = cloud.putWorkerSecret.bind(cloud);
      cloud.putWorkerSecret = (name, key, value) => {
        written[key] = value;
        originalPut(name, key, value);
      };
      await applyTestGateway(p.state, cloud, () => {}, undefined, {
        ...values,
        MCP_ACCESS_CLIENT_ID: "test-client-id",
        MCP_ACCESS_CLIENT_SECRET: "test-client-secret",
      });
      expect(written.FIRST).toBe("from-env");
      expect(written.SECOND).toBe("from-prompt");
      expect(written.THIRD).toBe("from-prompt");
      p.cleanup();
      const adopted = await prepareGateway(config([server]), f.base, cloud);
      expect(await collectWorkerSecrets(adopted.state, {})).toEqual({});
      adopted.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("retries failed capability sync without redeploying an unchanged Worker", async () => {
    const f = fixture();
    const cloud = new Fake();
    try {
      const p = await prepareGateway(
        config([localWorker]),
        f.base,
        cloud,
        new Set(),
        new Set(),
        undefined,
        true,
      );
      const synced = cloud.syncServer.bind(cloud);
      cloud.syncServer = (id) => {
        cloud.actions.push("sync-failed:" + id);
        return { status: "error", tools: [] };
      };
      await expect(
        applyTestGateway(
          p.state,
          cloud,
          () => {},
          () => ({ root: f.base, entrypoint: "src/index.ts", prebuilt: false }),
        ),
      ).rejects.toThrow("MCP capability sync failed");
      p.cleanup();
      expect(cloud.actions).toContain("deploy:bring-test");
      cloud.syncServer = synced;
      const retry = await prepareGateway(
        config([localWorker]),
        f.base,
        cloud,
        new Set(),
        new Set(),
        undefined,
        true,
      );
      expect(retry.state.operations.some((op) => op.type === "deploy-worker")).toBe(false);
      expect(retry.state.operations.some((op) => op.type === "sync-server")).toBe(true);
      expect((await applyTestGateway(retry.state, cloud)).synced).toEqual(["bring"]);
      retry.cleanup();
      const plan = await prepareGateway(config([localWorker]), f.base, cloud);
      expect(plan.plan.changes).toHaveLength(0);
      plan.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("refuses an invalid Worker Access policy without mutation", async () => {
    const f = fixture();
    const cloud = new Fake();
    cloud.apps[0]!.policies = [];
    try {
      await expect(prepareGateway(config([localWorker]), f.base, cloud)).rejects.toThrow(
        "Access Service Auth policy missing",
      );
      expect(cloud.actions).toEqual([]);
    } finally {
      f.cleanup();
    }
  });
  test("reads the Google Maps key from Doppler before registering the external server", async () => {
    const f = fixture();
    const cloud = new Fake();
    const doppler = { project: "mcp-gateway", config: "prd", key: "GOOGLE_MAPS_API_KEY" };
    const maps = {
      ...remote,
      id: "google-maps",
      name: "Google Maps",
      url: "https://endpoint-42.example.invalid/mcp",
      auth: { type: "header", name: "X-Goog-Api-Key", doppler },
    };
    try {
      const p = await prepareGateway(config([maps]), f.base, cloud);
      try {
        await expect(
          applyGateway(p.state, cloud, undefined, undefined, {}, () => {
            throw new Error("Doppler unavailable");
          }),
        ).rejects.toThrow("Doppler unavailable");
        expect(cloud.actions).toEqual([]);

        await applyGateway(p.state, cloud, undefined, undefined, {}, (ref) => {
          expect(ref).toEqual(doppler);
          return "test-key";
        });
        expect(cloud.upstreams).toContainEqual({
          id: maps.id,
          name: maps.name,
          hostname: maps.url,
          auth_type: "bearer",
        });
        expect(cloud.credentials.get("portal:google-maps")).toBe(
          JSON.stringify({ headers: { "X-Goog-Api-Key": "test-key" } }),
        );
        expect(cloud.portalValue?.servers).toContainEqual({ server_id: maps.id, on_behalf: false });
      } finally {
        await p.cleanup();
      }
      const converged = await prepareGateway(config([maps]), f.base, cloud);
      try {
        expect(converged.plan.changes).toEqual([]);
        await applyGateway(converged.state, cloud, undefined, undefined, {}, () => {
          throw new Error("No-op apply should not read Doppler");
        });
      } finally {
        await converged.cleanup();
      }
    } finally {
      f.cleanup();
    }
  });
  test("a failed Worker build cannot make Cloudflare changes", async () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      const p = await prepareGateway(config([localWorker, remote]), f.base, cloud);
      await expect(
        applyTestGateway(
          p.state,
          cloud,
          () => {},
          () => {
            throw new Error("verification failed");
          },
        ),
      ).rejects.toThrow("verification failed");
      expect(cloud.actions).toEqual([]);
      p.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("untracked existing Bring is redeployed without rotating its opaque secret", async () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      cloud.workers.add("bring-test");
      cloud.upstreams = [
        {
          id: "bring",
          name: "Bring!",
          hostname: "https://bring-test.acme.workers.dev/mcp",
          auth_type: "bearer",
        },
      ];
      cloud.portalValue!.servers = [{ server_id: "bring", on_behalf: false }];
      const p = await prepareGateway(config([localWorker]), f.base, cloud);
      expect(p.plan.changes.map((x) => x.description)).toContain("Deploy Worker bring-test");
      await applyTestGateway(
        p.state,
        cloud,
        () => {},
        () => ({ root: f.base, entrypoint: "src/index.ts", prebuilt: false }),
      );
      p.cleanup();
      expect(cloud.actions).toContain("deploy:bring-test");
      expect([...cloud.credentials.keys()]).toEqual([]);
      const p2 = await prepareGateway(config([localWorker]), f.base, cloud);
      expect(p2.plan.changes).toHaveLength(0);
      p2.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("explicit force redeploys an existing worker without rotating its secret", async () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      cloud.workers.add("bring-test");
      cloud.upstreams = [
        {
          id: "bring",
          name: "Bring!",
          hostname: "https://bring-test.acme.workers.dev/mcp",
          auth_type: "bearer",
        },
      ];
      cloud.portalValue!.servers = [{ server_id: "bring", on_behalf: false }];
      const p = await prepareGateway(config([localWorker]), f.base, cloud, new Set(["bring"]));
      expect(p.plan.changes.map((x) => x.description)).toContain("Deploy Worker bring-test");
      // A forced deployment never replaces existing Portal Bearer secrets.
      expect(p.state.operations.map((x) => x.type)).not.toContain("provision-secret");
      p.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("explicit replacement deploys the new worker and updates the upstream with matching credentials", async () => {
    const f = fixture();
    const cloud = new Fake();
    const server = {
      ...localWorker,
      worker: { ...localWorker.worker, secrets: { API_KEY: { env: "TEST_API_KEY" } } },
    };
    cloud.upstreams = [
      { id: "bring", name: "old", hostname: "https://old.example.com/mcp", auth_type: "bearer" },
    ];
    cloud.portalValue!.servers = [{ server_id: "bring", on_behalf: false }];
    try {
      await expect(prepareGateway(config([server]), f.base, cloud)).rejects.toThrow(
        "--replace-server bring",
      );
      const p = await prepareGateway(
        config([server]),
        f.base,
        cloud,
        new Set(),
        new Set(["bring"]),
      );
      expect(p.plan.changes.map((x) => x.description)).toContain("Replace MCP upstream bring");
      expect(p.plan.risks?.some((x) => x.level === "high")).toBe(true);
      await expect(collectWorkerSecrets(p.state, {})).rejects.toThrow("TEST_API_KEY");
      await expect(applyTestGateway(p.state, cloud, () => {}, undefined, {})).rejects.toThrow(
        "TEST_API_KEY",
      );
      expect(cloud.actions).toEqual([]);
      await applyTestGateway(
        p.state,
        cloud,
        () => {},
        () => ({ root: f.base, entrypoint: "src/index.ts", prebuilt: false }),
        {
          TEST_API_KEY: "api-key",
          MCP_ACCESS_CLIENT_ID: "test-client-id",
          MCP_ACCESS_CLIENT_SECRET: "test-client-secret",
        },
      );
      expect(cloud.upstreams[0].hostname).toBe("https://bring-test.acme.workers.dev/mcp");
      expect(cloud.credentials.get("portal:bring")).toContain("CF-Access-Client-Id");
      expect(cloud.actions.indexOf("deploy:bring-test")).toBeLessThan(
        cloud.actions.indexOf("delete-server:bring"),
      );
      expect(cloud.actions.indexOf("delete-server:bring")).toBeLessThan(
        cloud.actions.indexOf("create-server:bring"),
      );
      expect(cloud.actions).toContain("sync:bring");
      p.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("a replacement interrupted after deletion can be retried", async () => {
    const f = fixture();
    const cloud = new Fake();
    cloud.upstreams = [
      { id: "bring", name: "old", hostname: "https://old.example.com/mcp", auth_type: "bearer" },
    ];
    cloud.portalValue!.servers = [{ server_id: "bring", on_behalf: false }];
    const create = cloud.createServer.bind(cloud);
    try {
      const p = await prepareGateway(
        config([localWorker]),
        f.base,
        cloud,
        new Set(),
        new Set(["bring"]),
      );
      cloud.createServer = () => {
        throw new Error("temporary create failure");
      };
      await expect(
        applyTestGateway(
          p.state,
          cloud,
          () => {},
          () => ({ root: f.base, entrypoint: "src/index.ts", prebuilt: false }),
        ),
      ).rejects.toThrow("temporary create failure");
      p.cleanup();
      expect(cloud.upstreams).toHaveLength(0);
      cloud.createServer = create;
      const retry = await prepareGateway(
        config([localWorker]),
        f.base,
        cloud,
        new Set(),
        new Set(["bring"]),
      );
      await applyTestGateway(retry.state, cloud);
      expect(cloud.upstreams[0].hostname).toBe("https://bring-test.acme.workers.dev/mcp");
      expect(cloud.credentials.get("portal:bring")).toContain("CF-Access-Client-Id");
      retry.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("replacement of an existing worker always deploys the new revision", async () => {
    const f = fixture();
    const cloud = new Fake();
    cloud.workers.add("bring-test");
    cloud.upstreams = [
      { id: "bring", name: "old", hostname: "https://old.example.com/mcp", auth_type: "bearer" },
    ];
    try {
      const p = await prepareGateway(
        config([localWorker]),
        f.base,
        cloud,
        new Set(),
        new Set(["bring"]),
      );
      expect(
        p.state.operations.some((op) => op.type === "deploy-worker" && op.reason === "replace"),
      ).toBe(true);
      expect(p.state.operations.some((op) => op.type === "deploy-worker")).toBe(true);
      p.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("remote server attaches without creating a Worker", async () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      const p = await prepareGateway(config([remote]), f.base, cloud);
      expect(p.plan.changes).toHaveLength(2);
      await applyTestGateway(p.state, cloud);
      p.cleanup();
      expect(cloud.actions).toEqual(["create-server:imtakt", "update-portal", "sync:imtakt"]);
      expect(cloud.portalValue?.servers?.[0].server_id).toBe("imtakt");
    } finally {
      f.cleanup();
    }
  });
  test("new Worker provisions upstream secrets and Access service credentials", async () => {
    const f = fixture();
    const server = {
      ...localWorker,
      worker: { ...localWorker.worker, secrets: { BRING_LOGIN: { env: "TEST_MCP_LOGIN" } } },
    };
    const cloud = new Fake();
    try {
      const p = await prepareGateway(config([server]), f.base, cloud);
      const before = [...cloud.actions];
      await expect(applyTestGateway(p.state, cloud)).rejects.toThrow(
        "Missing required environment secret TEST_MCP_LOGIN",
      );
      expect(cloud.actions).toEqual(before);
      process.env.TEST_MCP_LOGIN = "mock-secret-value";
      const result = await applyTestGateway(p.state, cloud);
      p.cleanup();
      expect(result.synced).toEqual(["bring"]);
      expect(cloud.credentials.get("portal:bring")).toContain("CF-Access-Client-Id");
      expect(cloud.credentials.get("worker:bring-test")).toBe("mock-secret-value");
      expect(cloud.actions).toContain("deploy:bring-test");
    } finally {
      delete process.env.TEST_MCP_LOGIN;
      f.cleanup();
    }
  });
  test("untracked Worker is redeployed and registered using Access Service Auth", async () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      cloud.workers.add("bring-test");
      const p = await prepareGateway(config([localWorker]), f.base, cloud);
      await applyTestGateway(p.state, cloud);
      p.cleanup();
      const token = cloud.credentials.get("worker:bring-test")!;
      expect(token).toBeUndefined();
      expect(cloud.credentials.get("portal:bring")).toContain("CF-Access-Client-Id");
      expect(cloud.actions).toContain("deploy:bring-test");
      expect(cloud.actions).toContain("sync:bring");
    } finally {
      f.cleanup();
    }
  });
  test("portal membership follows configuration while retained preferences survive", async () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      cloud.portalValue!.code_mode = "off";
      cloud.upstreams = [
        { id: "imtakt", name: "imtakt", hostname: remote.url, auth_type: "unauthenticated" },
      ];
      cloud.portalValue!.servers = [
        { server_id: "imtakt", on_behalf: false, updated_tools: [{ name: "x", enabled: false }] },
        { server_id: "unmanaged" },
      ];
      const p = await prepareGateway(config([remote]), f.base, cloud);
      expect(p.plan.changes.some((x) => x.before?.includes("unmanaged"))).toBe(true);
      await applyTestGateway(p.state, cloud);
      p.cleanup();
      expect(cloud.portalValue?.code_mode).toBe("opt_in");
      expect(cloud.portalValue?.servers?.[0].updated_tools).toEqual([
        { name: "x", enabled: false },
      ]);
      expect(cloud.portalValue?.servers?.map((s) => s.server_id)).toEqual(["imtakt"]);
      const next = await prepareGateway(config([remote]), f.base, cloud);
      expect(next.plan.changes).toHaveLength(0);
      next.cleanup();
    } finally {
      f.cleanup();
    }
  });
});

test("Access Service Auth keeps only environment references in gateway config", async () => {
  const current = config([
    {
      ...localWorker,
      worker: { ...localWorker.worker, name: "mcp-bring" },
      auth: {
        type: "access-service-token",
        clientIdEnv: "MCP_ACCESS_CLIENT_ID",
        clientSecretEnv: "MCP_ACCESS_CLIENT_SECRET",
      },
    },
  ]);
  const auth = current.servers[0]!.auth;
  expect(auth.type).toBe("access-service-token");
  expect(JSON.stringify(current)).not.toContain("CF-Access-Client-Secret");
  expect(() =>
    config([
      {
        ...localWorker,
        auth: {
          type: "access-service-token",
          clientIdEnv: "MCP_ACCESS_CLIENT_ID",
          clientSecretEnv: "plain-secret-with-hyphens",
        },
      },
    ]),
  ).toThrow();
});
