import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, workerEndpoint, resolveWithin } from "../src/cli/config";
import {
  CfCli,
  type Cloudflare,
  type PortalRemote,
  type ServerRemote,
} from "../src/cli/cloudflare";
import { prepareGateway, applyGateway, rotateGeneratedBearer } from "../src/cli/reconcile";
import { validateAdapter, adapterPrompt, generateAdapter } from "../src/cli/adapter";
import { hashSource, prepareSource, ensureGeneratedPath } from "../src/cli/source";
import { planView, resultView, validationView } from "../src/cli/views";
import { checkBuildRequirements, discoverSource, validateDiscovery } from "../src/cli/discovery";

const remote = {
  id: "imtakt",
  name: "imtakt",
  type: "remote",
  transport: "streamable-http",
  url: "https://endpoint-33.example.invalid/mcp",
  auth: { type: "none" },
  enabled: true,
};
const localWorker = {
  id: "bring",
  name: "Bring!",
  type: "worker",
  source: { type: "local", path: "./src-test" },
  worker: { name: "bring-test", entrypoint: "src/index.ts", compatibilityDate: "2026-10-27" },
  auth: { type: "generated-bearer" },
  enabled: true,
};
const config = (servers: any[]) =>
  schema.parse({
    version: 1,
    portal: {
      id: "mcp",
      name: "MCP",
      hostname: "mcp.example.com",
      workersDevSubdomain: "acme",
      codeMode: "opt_in",
    },
    servers,
  });
describe("semantic CLI views", () => {
  test("no-op views omit empty sections and duplicate counts", () => {
    const view = planView({ summary: "Reconcile (0 operations)", changes: [], risks: [] });
    expect(view.summary?.label).toBe("Already up to date");
    expect(view.sections).toEqual([]);
    expect(resultView("Gateway apply", { operations: 0, synced: [] }).sections).toEqual([]);
  });
  test("preserves planned changes and their risk assessments", () => {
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
        servers: [{ id: "x", type: "remote", enabled: false }],
      }).sections[1].rows[0].state,
    ).toBe("disabled");
  });
});
class Fake implements Cloudflare {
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
  credentials = new Map<string, string>();
  actions: string[] = [];
  portal() {
    return this.portalValue;
  }
  servers() {
    return this.upstreams;
  }
  worker(name: string) {
    return this.workers.has(name) ? { name } : undefined;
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
  updateServer(id: string, payload: any) {
    this.actions.push("update-server");
    this.credentials.set("portal:" + id, payload.auth_credentials);
  }
  syncServer(id: string) {
    this.actions.push("sync:" + id);
    return { status: "ready", tools: [{ name: "foo" }] };
  }
  deployWorker(args: any) {
    this.actions.push("deploy:" + args.name);
    this.workers.add(args.name);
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
  test("discovery rejects invalid contracts and retries with validation feedback", () => {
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
              notes: "test",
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
              notes: "Worker entrypoint found",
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
        validateDiscovery({ ...result, secrets: ["MCP_UPSTREAM_TOKEN"] }, root),
      ).toThrow();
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
  test("adapter generation retries invalid output and stops on unsupported", () => {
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
            }),
          );
        }
      });
      expect(calls).toBe(2);
      expect(feedback).toContain("previous response was rejected");
      expect(generated.status).toBe("ready");
      expect(generated.dependencies).toEqual({ agents: "0.32.0" });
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
            }),
          );
        }),
      ).toThrow("Adapter unsupported");
      expect(calls).toBe(1);
    } finally {
      f.cleanup();
    }
  });
  test("local Worker fingerprints are isolated to their own source directory", () => {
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
  test("worker fingerprint detects package metadata and dependency changes", () => {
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
  test("typed remote and local Worker endpoints", () => {
    const c = config([remote, localWorker]);
    expect(c.servers).toHaveLength(2);
    expect(workerEndpoint(c, c.servers[1] as any)).toBe("https://bring-test.acme.workers.dev/mcp");
    expect(() => config([{ ...remote, url: "http://bad/mcp" }])).toThrow();
    expect(() => config([{ ...remote, auth: { type: "generated-bearer" } }])).toThrow();
    expect(() => config([remote, remote])).toThrow();
    expect(
      (config([{ ...localWorker, adapter: { mode: "codex" } }]).servers[0] as any).adapter.model,
    ).toBe("gpt-6.1-terra");
  });
  test("generated paths cannot traverse or overwrite other source files", () => {
    expect(() => ensureGeneratedPath("/tmp/repo", "src/__mcp_adapter__/../../escape.ts")).toThrow();
    expect(() => ensureGeneratedPath("/tmp/repo", "src/index.ts")).toThrow();
    expect(() => resolveWithin("/tmp/repo", "../esc")).toThrow();
  });
  test("model contract strictly validates files and package versions", () => {
    const output = {
      contractVersion: 1,
      status: "ready",
      reason: "",
      entrypoint: "src/__mcp_adapter__/main.ts",
      files: [{ path: "src/__mcp_adapter__/main.ts", content: "export default {}" }],
      dependencies: { agents: "0.32.0" },
    };
    expect(validateAdapter(output, "/tmp/repo").files).toHaveLength(1);
    expect(() => validateAdapter({ ...output, foo: 123 }, "/tmp/repo")).toThrow();
    expect(() =>
      validateAdapter(
        { ...output, files: [{ path: "src/__mcp_adapter__/main.ts", content: "eval('x')" }] },
        "/tmp/repo",
      ),
    ).toThrow();
    expect(() =>
      validateAdapter({ ...output, dependencies: { evil: "https://example.com" } }, "/tmp/repo"),
    ).toThrow();
    expect(() =>
      validateAdapter({ ...output, dependencies: { agents: "^0.32.0" } }, "/tmp/repo"),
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
        },
        "/tmp/repo",
      ),
    ).toThrow("Adapter unsupported");
  });
});
describe("Cloudflare CLI compatibility", () => {
  test("recognizes existing scripts via scripts-search", () => {
    const commands: string[] = [];
    const cf = new CfCli("/tmp/mcp", undefined, (_bin, args) => {
      commands.push(args.join(" "));
      return JSON.stringify([{ name: "homelab-bring-mcp" }]);
    });
    expect(cf.worker("homelab-bring-mcp")?.name).toBe("homelab-bring-mcp");
    expect(commands[0]).toContain("workers scripts search --name homelab-bring-mcp");
  });
  test("patches a single secret using a private request body", () => {
    let args: string[] = [];
    let body: any;
    const cf = new CfCli("/tmp/mcp", undefined, (_bin, argv) => {
      args = argv;
      body = JSON.parse(
        require("node:fs").readFileSync(argv[argv.indexOf("--body") + 1].slice(1), "utf8"),
      );
      return "{}";
    });
    cf.putWorkerSecret("worker", "TOKEN", "example-secret");
    expect(args.slice(0, 5)).toEqual(["workers", "secrets", "bulk", "--worker", "worker"]);
    expect(args.join(" ")).not.toContain("example-secret");
    expect(body).toEqual({ secrets: { TOKEN: { type: "secret_text", text: "example-secret" } } });
  });
});
describe("safe reconciliation", () => {
  test("existing Bring is adopted and keeps its opaque secret", () => {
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
      const p = prepareGateway(config([localWorker]), f.base, cloud, f.state);
      expect(p.plan.changes.map((x) => x.description)).toEqual([
        "Adopt existing Worker without deploying",
      ]);
      applyGateway(p.state, cloud);
      p.cleanup();
      expect(cloud.actions).not.toContain("deploy:bring-test");
      expect([...cloud.credentials.keys()]).toEqual([]);
      const p2 = prepareGateway(config([localWorker]), f.base, cloud, f.state);
      expect(p2.plan.changes).toHaveLength(0);
      p2.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("explicit force redeploys an adopted worker without rotating its bearer", () => {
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
      const p = prepareGateway(config([localWorker]), f.base, cloud, f.state, new Set(["bring"]));
      expect(p.plan.changes.map((x) => x.description)).toContain("Deploy Worker bring-test");
      // A forced deployment never replaces existing Portal Bearer secrets.
      expect(p.state.operations.map((x) => x.type)).not.toContain("provision-secret");
      p.cleanup();
    } finally {
      f.cleanup();
    }
  });
  test("remote server attaches without creating a Worker", () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      const p = prepareGateway(config([remote]), f.base, cloud, f.state);
      expect(p.plan.changes).toHaveLength(2);
      applyGateway(p.state, cloud);
      p.cleanup();
      expect(cloud.actions).toEqual(["create-server:imtakt", "update-portal", "sync:imtakt"]);
      expect(cloud.portalValue?.servers?.[0].server_id).toBe("imtakt");
    } finally {
      f.cleanup();
    }
  });
  test("new Worker provisions its own referenced secrets and a random shared Bearer token", () => {
    const f = fixture();
    const server = {
      ...localWorker,
      worker: { ...localWorker.worker, secrets: { BRING_LOGIN: { env: "TEST_MCP_LOGIN" } } },
    };
    const cloud = new Fake();
    try {
      const p = prepareGateway(config([server]), f.base, cloud, f.state);
      const before = [...cloud.actions];
      expect(() => applyGateway(p.state, cloud)).toThrow(
        "Missing required environment secret TEST_MCP_LOGIN",
      );
      expect(cloud.actions).toEqual(before);
      process.env.TEST_MCP_LOGIN = "mock-secret-value";
      const result = applyGateway(p.state, cloud);
      p.cleanup();
      expect(result.synced).toEqual(["bring"]);
      expect(cloud.credentials.get("worker:bring-test")).toBe(
        cloud.credentials.get("portal:bring"),
      );
      expect(cloud.credentials.get("worker:bring-test")).toMatch(/^[a-f0-9]{64}$/);
      expect(cloud.actions).toContain("deploy:bring-test");
    } finally {
      delete process.env.TEST_MCP_LOGIN;
      f.cleanup();
    }
  });
  test("existing Worker, missing upstream: random shared token to both services", () => {
    const f = fixture();
    try {
      const cloud = new Fake();
      cloud.workers.add("bring-test");
      const p = prepareGateway(config([localWorker]), f.base, cloud, f.state);
      applyGateway(p.state, cloud);
      p.cleanup();
      const token = cloud.credentials.get("worker:bring-test")!;
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(cloud.credentials.get("portal:bring")).toBe(token);
      expect(cloud.actions).not.toContain("deploy:bring-test");
      expect(cloud.actions).toContain("sync:bring");
    } finally {
      f.cleanup();
    }
  });
  test("rotation changes both secrets and syncs", () => {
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
    const before = "a".repeat(64);
    cloud.credentials.set("worker:bring-test", before);
    cloud.credentials.set("portal:bring", before);
    const result = rotateGeneratedBearer(
      config([localWorker]),
      config([localWorker]).servers[0],
      cloud,
    );
    expect(result.status).toBe("rotated");
    expect(cloud.credentials.get("worker:bring-test")).toMatch(/^[a-f0-9]{64}$/);
    expect(cloud.credentials.get("portal:bring")).toBe(cloud.credentials.get("worker:bring-test"));
    expect(cloud.credentials.get("portal:bring")).not.toBe(before);
  });
  test("portal membership follows configuration while retained preferences survive", () => {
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
      const p = prepareGateway(config([remote]), f.base, cloud, f.state);
      expect(p.plan.changes.some((x) => x.before?.includes("unmanaged"))).toBe(true);
      applyGateway(p.state, cloud);
      p.cleanup();
      expect(cloud.portalValue?.code_mode).toBe("opt_in");
      expect(cloud.portalValue?.servers?.[0].updated_tools).toEqual([
        { name: "x", enabled: false },
      ]);
      expect(cloud.portalValue?.servers?.map((s) => s.server_id)).toEqual(["imtakt"]);
      const next = prepareGateway(config([remote]), f.base, cloud, f.state);
      expect(next.plan.changes).toHaveLength(0);
      next.cleanup();
    } finally {
      f.cleanup();
    }
  });
});
