#!/usr/bin/env bun
import {
  createInteractiveConfirmation,
  createInteractiveReporter,
  createTextReporter,
  createRuntime,
  runPreparedApply,
  writeJsonResult,
} from "@sphr2k/clackcli";
import { resolve } from "node:path";
import { loadConfig } from "./config";
import { CfCli } from "./cloudflare";
import { prepareGateway, applyGateway, rotateGeneratedBearer } from "./reconcile";
import { diagnosticView, planView, resultView, validationView, writeView } from "./views";
import { addServer } from "./add";
import { collectWorkerSecrets, interactiveSecretPrompt } from "./secrets";
import { isUserCancelled } from "@sphr2k/clackcli";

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
const onlyServer = value("--only-server");
const replaceServer = value("--replace-server");
const usage =
  "Usage: bun run gateway <add|validate|plan|apply|rotate SERVER_ID> [--config FILE] [--json] [--yes] [--force-worker ID] [--replace-server ID] [--only-server ID]\n";

const repoRoot = resolve(import.meta.dir, "../..");
try {
  if (!["add", "validate", "plan", "apply", "rotate"].includes(command)) {
    writeView(
      runtime,
      {
        title: "Gateway usage",
        sections: [
          { title: "Commands", rows: [{ kind: "fact", label: "Usage", value: usage.trim() }] },
        ],
      },
      "stderr",
    );
    process.exitCode = 2;
  } else {
    const { config, baseDir } = loadConfig(configFile);
    if (command === "add") {
      if (json || yes)
        throw new Error("gateway add is interactive and does not support --json or --yes");
      const added = await addServer(runtime, configFile, value("--model") || "gpt-6.1-terra");
      if (added)
        writeView(runtime, {
          title: "MCP server added",
          summary: { assessment: "ok", label: `${added.id} saved` },
          sections: [
            {
              title: "Next",
              rows: [
                { kind: "fact", label: "Review", value: "Run gateway plan, then gateway apply" },
              ],
            },
          ],
        });
    } else if (command === "validate") {
      const result = {
        valid: true,
        portal: config.portal.hostname,
        servers: config.servers.map((s) => ({ id: s.id, type: s.type, enabled: s.enabled })),
      };
      if (json) writeJsonResult(result, runtime);
      else writeView(runtime, validationView(result));
    } else {
      const cf = new CfCli(repoRoot);
      if (command === "rotate") {
        const id = args[0];
        const server = config.servers.find((s) => s.id === id);
        if (!server) throw new Error("Unknown server id: " + id);
        const plan = {
          summary: "Rotate generated Bearer credential for " + id,
          changes: [{ description: "Replace Worker and Portal Bearer secret", after: id }],
          risks: [
            {
              description: "Requests may fail until both services are updated",
              level: "high" as const,
            },
          ],
        };
        if (!json) writeView(runtime, planView(plan), "stderr");
        const outcome = await runPreparedApply({
          prepared: { plan, state: server, cleanup() {} },
          runtime,
          confirm: runtime.capabilities.interactive
            ? createInteractiveConfirmation(runtime)
            : undefined,
          bypassConfirmation: yes,
          apply: (s) => rotateGeneratedBearer(config, s, cf),
        });
        if (outcome.status === "applied") {
          if (json) writeJsonResult(outcome.value, runtime);
          else writeView(runtime, resultView("Credential rotation", outcome.value));
        }
        if (outcome.status === "failed")
          writeView(
            runtime,
            diagnosticView("Credential rotation", String(outcome.error)),
            "stderr",
          );
        process.exitCode = outcome.exitCode;
      } else {
        const statePath = resolve(repoRoot, ".mcp-gateway/state.json");
        if (
          forceWorker &&
          !config.servers.some((s) => s.id === forceWorker && s.type === "worker")
        ) {
          throw new Error("Unknown --force-worker id: " + forceWorker);
        }
        if (replaceServer && !config.servers.some((s) => s.id === replaceServer && s.enabled))
          throw new Error("Unknown or disabled --replace-server id: " + replaceServer);
        const prepared = prepareGateway(
          config,
          baseDir,
          cf,
          statePath,
          new Set(forceWorker ? [forceWorker] : []),
          new Set(replaceServer ? [replaceServer] : []),
          onlyServer,
        );
        if (command === "plan") {
          if (json) writeJsonResult(prepared.plan, runtime);
          else writeView(runtime, planView(prepared.plan));
          await prepared.cleanup();
        } else {
          if (!json && prepared.plan.changes.length > 0)
            writeView(runtime, planView(prepared.plan), "stderr");
          const reporter = runtime.capabilities.interactive
            ? createInteractiveReporter(runtime)
            : createTextReporter(runtime);
          const outcome = await runPreparedApply({
            prepared,
            runtime,
            confirm: runtime.capabilities.interactive
              ? createInteractiveConfirmation(runtime)
              : undefined,
            bypassConfirmation: yes,
            apply: async (s) => {
              const secrets = await collectWorkerSecrets(
                s,
                process.env,
                runtime.capabilities.interactive && !json
                  ? interactiveSecretPrompt(runtime)
                  : undefined,
              );
              const activity = reporter.start("Applying gateway changes");
              try {
                const result = applyGateway(
                  s,
                  cf,
                  (message) => activity.message(message),
                  undefined,
                  secrets,
                );
                activity.complete("Gateway changes applied");
                return result;
              } catch (error) {
                activity.fail("Gateway apply failed");
                throw error;
              }
            },
          });
          if (outcome.status === "applied" || outcome.status === "noop") {
            const result =
              outcome.status === "applied" ? outcome.value : { operations: 0, synced: [] };
            if (json) writeJsonResult(result, runtime);
            else writeView(runtime, resultView("Gateway apply", result));
          }
          if (outcome.status === "failed")
            writeView(runtime, diagnosticView("Gateway apply", String(outcome.error)), "stderr");
          process.exitCode = outcome.exitCode;
        }
      }
    }
  }
} catch (error) {
  if (isUserCancelled(error)) process.exitCode = 130;
  else {
    writeView(
      runtime,
      diagnosticView("Gateway", error instanceof Error ? error.message : String(error)),
      "stderr",
    );
    process.exitCode = 2;
  }
}
