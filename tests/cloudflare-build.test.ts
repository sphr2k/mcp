import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { readBuildOutput } from "@cloudflare/build-output-utils";
import { CloudflareBuild } from "../src/cli/cloudflare-build";

const fingerprint = "a".repeat(64);
const worker = (root: string, overrides: Record<string, unknown> = {}) => ({
  root,
  entrypoint: "src/index.ts",
  name: "mcp-bring",
  date: "2026-10-27",
  flags: ["nodejs_compat"],
  fingerprint,
  vars: { FOO: "bar" },
  ...overrides,
});
const manifest = (name: string) =>
  ({
    workers: {
      default: {
        config: {
          name,
          manifest: { mainModule: "index.js" },
          env: { MCP_DEPLOY_FINGERPRINT: { type: "text", value: fingerprint } },
        },
        bundleDir: "/tmp/bundle",
      },
    },
  }) as unknown as Awaited<ReturnType<typeof readBuildOutput>>;

describe("typed Cloudflare Worker build/deploy boundary", () => {
  test("builds and deploys prebuilt output with explicit argv, no shell or logs parsing", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-build-"));
    const seen: Array<{ binary: string; args: string[]; options: Record<string, unknown> }> = [];
    try {
      const build = new CloudflareBuild(
        "/tmp/project",
        "production",
        async (binary, args, options) => {
          seen.push({ binary, args, options });
          return { stdout: "human-readable deployment message with unexpected JSON {" };
        },
        async () => manifest("mcp-bring"),
      );
      await build.deployWorker(worker(root));
      expect(seen.map((x) => x.args)).toEqual([
        ["build", "--profile", "production"],
        ["deploy", "--prebuilt", "--mode", "production", "--profile", "production"],
      ]);
      expect(seen.every((x) => x.binary === "/tmp/project/node_modules/.bin/cf")).toBe(true);
      expect(seen.every((x) => x.options.cwd === root && x.options.timeout === 120_000)).toBe(true);
      const config = readFileSync(join(root, "cloudflare.config.ts"), "utf8");
      expect(config).toContain(fingerprint);
      expect(config).toContain('"FOO":{"type":"text","value":"bar"}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("prebuilt adapter deploy skips build but rejects wrong Worker metadata", async () => {
    const calls: string[][] = [];
    const right = new CloudflareBuild(
      "/tmp",
      undefined,
      async (_bin, args) => {
        calls.push(args);
      },
      async () => manifest("mcp-bring"),
    );
    await right.deployWorker(worker("/tmp", { prebuilt: true }));
    expect(calls).toEqual([["deploy", "--prebuilt", "--mode", "production"]]);
    const wrong = new CloudflareBuild(
      "/tmp",
      undefined,
      async (_bin, args) => {
        calls.push(args);
      },
      async () => manifest("other"),
    );
    await expect(wrong.deployWorker(worker("/tmp", { prebuilt: true }))).rejects.toThrow(
      "expected mcp-bring",
    );
    expect(calls).toHaveLength(1);
  });

  test("prebuilt output with incorrect fingerprint is rejected before deployment", async () => {
    let executed = false;
    const bad = new CloudflareBuild(
      "/tmp",
      undefined,
      async () => {
        executed = true;
      },
      async () =>
        ({
          workers: {
            default: {
              config: {
                name: "mcp-bring",
                manifest: { mainModule: "index.js" },
                env: { MCP_DEPLOY_FINGERPRINT: { type: "text", value: "b".repeat(64) } },
              },
              bundleDir: "/tmp/bundle",
            },
          },
        }) as unknown as Awaited<ReturnType<typeof readBuildOutput>>,
    );
    await expect(bad.deployWorker(worker("/tmp", { prebuilt: true }))).rejects.toThrow(
      "fingerprint differs",
    );
    expect(executed).toBe(false);
  });

  test("generates a container definition and Durable Object export for container Workers", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-build-"));
    try {
      const build = new CloudflareBuild(
        "/tmp/project",
        undefined,
        async () => {},
        async () => manifest("fixture-yt-dlp"),
      );
      await build.buildWorker(
        worker(root, {
          name: "fixture-yt-dlp",
          containers: {
            YTDLP_CONTAINER: {
              name: "fixture-yt-dlp-container",
              className: "YtDlpContainer",
              dockerfile: "Dockerfile",
              instanceType: "lite",
            },
          },
        }),
      );
      const config = readFileSync(join(root, "cloudflare.config.ts"), "utf8");
      expect(config).toContain("defineContainer");
      expect(config).toContain('"dockerfile":"./Dockerfile"');
      expect(config).toContain('"YtDlpContainer": exports.durableObject');
      expect(config).toContain("container: c0");
      expect(config).toContain("containers: [c0]");
      expect(config).toContain(
        '"YTDLP_CONTAINER": {\n      "type": "durable-object",\n      "worker": "fixture-yt-dlp",\n      "exportName": "YtDlpContainer"',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not leak CLI stderr, stdout, or secret material in failure", async () => {
    const secret = "fake-secret-do-not-output";
    const cli = new CloudflareBuild(
      "/tmp",
      undefined,
      async () => {
        throw Object.assign(new Error(`upload failed ${secret}`), {
          exitCode: 42,
          stderr: secret,
          stdout: secret,
        });
      },
      async () => manifest("mcp-bring"),
    );
    await expect(cli.deployWorker(worker("/tmp", { prebuilt: true }))).rejects.toThrow(
      "cf deploy failed (exit 42)",
    );
    try {
      await cli.deployWorker(worker("/tmp", { prebuilt: true }));
    } catch (err) {
      expect(String(err)).not.toContain(secret);
    }
  });
});
