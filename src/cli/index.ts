#!/usr/bin/env bun
import { createInteractiveConfirmation, createRuntime, renderPlan, runPreparedApply, writeJsonResult } from "@sphr2k/clackcli";
import { resolve } from "node:path";
import { loadConfig } from "./config";
import { CfCli } from "./cloudflare";
import { prepareGateway, applyGateway, rotateGeneratedBearer } from "./reconcile";

const runtime = createRuntime();
const args = process.argv.slice(2);
const command = args.shift() || "help";
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const configFile = value("--config") || "config/portal.yaml";
const json = args.includes("--json");
const yes = args.includes("--yes");
const forceWorker = value("--force-worker");
const usage = "Usage: bun run gateway <validate|plan|apply|rotate SERVER_ID> [--config FILE] [--json] [--yes] [--force-worker ID]\n";
const repoRoot = resolve(import.meta.dir, "../..");
try {
  if (!["validate", "plan", "apply", "rotate"].includes(command)) {
    runtime.stderr.write(usage);
    process.exitCode = 2;
  } else {
    const { config, baseDir } = loadConfig(configFile);
    if (command === "validate") {
      const result = { valid: true, portal: config.portal.hostname,
        servers: config.servers.map(s => ({ id: s.id, type: s.type, enabled: s.enabled })) };
      if (json) writeJsonResult(result, runtime);
      else runtime.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else {
      const cf = new CfCli(repoRoot);
      if (command === "rotate") {
        const id = args[0];
        const server = config.servers.find(s => s.id === id);
        if (!server) throw new Error("Unknown server id: " + id);
        const plan = { summary: "Rotate generated Bearer credential for " + id,
          changes: [{ description: "Replace Worker and Portal Bearer secret", after: id }],
          risks: [{ description: "Requests may fail until both services are updated", level: "high" as const }] };
        if (!json) runtime.stderr.write(renderPlan(plan));
        const outcome = await runPreparedApply({
          prepared: { plan, state: server, cleanup() {} }, runtime,
          confirm: runtime.capabilities.interactive ? createInteractiveConfirmation(runtime) : undefined,
          bypassConfirmation: yes,
          apply: (s) => rotateGeneratedBearer(config, s, cf),
        });
        if (outcome.status === "applied") writeJsonResult(outcome.value, runtime);
        if (outcome.status === "failed") runtime.stderr.write(String(outcome.error) + "\n");
        process.exitCode = outcome.exitCode;
      } else {
        const statePath = resolve(repoRoot, ".mcp-gateway/state.json");
        if (forceWorker && !config.servers.some(s => s.id === forceWorker && s.type === "worker")) {
          throw new Error("Unknown --force-worker id: " + forceWorker);
        }
        const prepared = prepareGateway(config, baseDir, cf, statePath, new Set(forceWorker ? [forceWorker] : []));
        if (command === "plan") {
          if (json) writeJsonResult(prepared.plan, runtime);
          else runtime.stdout.write(renderPlan(prepared.plan));
          await prepared.cleanup();
        } else {
          if (!json) runtime.stderr.write(renderPlan(prepared.plan));
          const outcome = await runPreparedApply({
            prepared,
            runtime,
            confirm: runtime.capabilities.interactive ? createInteractiveConfirmation(runtime) : undefined,
            bypassConfirmation: yes,
            apply: (s) => applyGateway(s, cf, message => runtime.stderr.write(message + "\n")),
          });
          if (outcome.status === "applied") writeJsonResult(outcome.value, runtime);
          else if (outcome.status === "noop") writeJsonResult({ operations: 0, synced: [] }, runtime);
          if (outcome.status === "failed") runtime.stderr.write(String(outcome.error) + "\n");
          process.exitCode = outcome.exitCode;
        }
      }
    }
  }
} catch (error) {
  runtime.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 2;
}
