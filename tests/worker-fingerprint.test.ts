import { test, expect } from "bun:test";
import { loadConfig } from "../src/cli/config";
import { prepareSource } from "../src/cli/source";
import { workerFingerprint } from "../src/cli/worker-fingerprint";
import offersConfig from "../workers/offers/cloudflare.config";

// The independent Cloudflare Builds deployment must not erase the controller's
// state fingerprint when a routine main-branch build publishes the same Worker.
test("Cloudflare Builds Offers fingerprint matches declarative gateway reconciliation", () => {
  const { config, baseDir } = loadConfig("config/portal.yaml");
  const server = config.servers.find((s) => s.id === "offers");
  if (!server || server.deployment !== "managed") throw new Error("Offers worker missing");
  expect(offersConfig.worker.env?.CACHE).toEqual({
    type: "r2",
    name: server.worker.r2?.CACHE?.bucket,
  });
  const source = prepareSource(server, baseDir);
  try {
    expect(offersConfig.worker.env?.MCP_DEPLOY_FINGERPRINT).toEqual({
      type: "text",
      value: workerFingerprint(source.fingerprint, server),
    });
  } finally {
    source.cleanup();
  }
});
