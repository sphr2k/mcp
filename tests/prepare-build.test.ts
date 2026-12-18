import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { schema, workerEndpoint, resolveWithin } from "../src/cli/config";
import { validateAdapter, adapterPrompt, generateAdapter } from "../src/cli/adapter";
import { hashSource, prepareSource, ensureGeneratedPath } from "../src/cli/source";
import { validationView } from "../src/cli/views";
import { checkBuildRequirements, discoverSource, validateDiscovery } from "../src/cli/discovery";
import { ignoreInputWhileWorking, runBackgroundTask } from "../src/cli/background-task";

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
const external = {
  id: "flareding",
  name: "Flareding",
  deployment: "external",
  worker: { name: "flareding-staging" },
  url: "https://bookmarks.example.com/mcp",
  auth: {
    type: "access-service-token",
    clientIdEnv: "MCP_ACCESS_CLIENT_ID",
    clientSecretEnv: "MCP_ACCESS_CLIENT_SECRET",
    applicationId: "a657831b-0cbe-47e4-b17a-967d725defa1",
    serviceTokenId: "056a8ce3-f521-40ce-9e12-604dcf52edb2",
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
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

describe("semantic CLI views", () => {
  test("validationView reports enabled and disabled servers", () => {
    expect(
      validationView({
        portal: "example.com",
        servers: [{ id: "x", deployment: "external", enabled: false }],
      }).sections[1].rows[0].state,
    ).toBe("disabled");
  });
});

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

test("schema requires explicit deployment lifecycle and independent auth", () => {
  const c = config([external, localWorker, remote]);
  expect(c.servers.map((server) => server.deployment)).toEqual(["external", "managed", "external"]);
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
    config([{ ...external, auth: { type: "bearer", tokenEnv: "BOOKMARK_TOKEN" } }]).servers[0]?.auth
      .type,
  ).toBe("bearer");
  expect(config([{ ...external, auth: { type: "none" } }]).servers[0]?.auth.type).toBe("none");
  expect(config([{ ...remote, auth: external.auth }]).servers[0]?.auth.type).toBe(
    "access-service-token",
  );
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
