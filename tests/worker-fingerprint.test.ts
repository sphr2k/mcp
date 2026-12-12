import { test, expect } from "bun:test";
import { loadConfig } from "../src/cli/config";
import { prepareSource } from "../src/cli/source";
import { workerFingerprint } from "../src/cli/worker-fingerprint";
import { devWorkerConfig } from "../scripts/dev-config";

// The independent Cloudflare Builds deployment must not erase the controller's
// state fingerprint when a routine main-branch build publishes the same Worker.
test("Cloudflare Builds Offers fingerprint matches declarative gateway reconciliation", () => {
  const { config, baseDir } = loadConfig("config/portal.yaml");
  const server = config.servers.find((s) => s.id === "offers");
  if (!server || server.deployment !== "managed") throw new Error("Offers worker missing");
  const source = prepareSource(server, baseDir);
  try {
    const fingerprint = workerFingerprint(source.fingerprint, server);
    const generated = devWorkerConfig(server, "./src/index.ts", fingerprint);
    expect(generated.env.CACHE).toEqual({ type: "r2", name: server.worker.r2?.CACHE?.bucket });
    expect(generated.env.MCP_DEPLOY_FINGERPRINT).toEqual({ type: "text", value: fingerprint });
  } finally {
    source.cleanup();
  }
});
