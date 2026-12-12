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
import { readFileSync } from "node:fs";
import { loadConfig } from "./config";
import CloudflareSDK from "cloudflare";
import { CloudflareApi } from "./cloudflare-api";
import { CloudflareBuild } from "./cloudflare-build";
import { cloudflareCredentials } from "./cloudflare-auth";
import { prepareGateway, applyGateway } from "./reconcile";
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
  "Usage: bun run gateway <add|validate|plan|apply> [--config FILE] [--json] [--yes] [--force-worker ID] [--replace-server ID] [--only-server ID]\n";

const repoRoot = resolve(import.meta.dir, "../..");
try {
  if (!["add", "validate", "plan", "apply"].includes(command)) {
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
        servers: config.servers.map((s) => ({
          id: s.id,
          deployment: s.deployment,
          enabled: s.enabled,
        })),
      };
      if (json) writeJsonResult(result, runtime);
      else writeView(runtime, validationView(result));
    } else {
      // Operator commands require the private ownership inventory before credentials.
      const production = JSON.parse(
        readFileSync(resolve(repoRoot, "tofu/cloudflare.json"), "utf8"),
      );
      const { apiToken, accountId } = await cloudflareCredentials(repoRoot);
      if (
        command === "apply" &&
        accountId === production.account_id &&
        (config.portal.id === production.portal.id ||
          config.portal.hostname === production.portal.hostname ||
          config.servers.some(
            (server) =>
              Object.hasOwn(production.servers, server.id) ||
              (server.deployment === "managed" &&
                Object.hasOwn(production.workers, server.worker.name)),
          ))
      )
        throw new Error(
          "OpenTofu owns the production Gateway. Use bun scripts/tofu.ts plan and apply the reviewed plan.",
        );
      const cf = new CloudflareApi(
        accountId,
        new CloudflareSDK({ apiToken }),
        new CloudflareBuild(repoRoot),
      );
      if (
        forceWorker &&
        !config.servers.some((s) => s.id === forceWorker && s.deployment === "managed")
      ) {
        throw new Error("Unknown --force-worker id: " + forceWorker);
      }
      if (replaceServer && !config.servers.some((s) => s.id === replaceServer && s.enabled))
        throw new Error("Unknown or disabled --replace-server id: " + replaceServer);
      const prepared = await prepareGateway(
        config,
        baseDir,
        cf,
        new Set(forceWorker ? [forceWorker] : []),
        new Set(replaceServer ? [replaceServer] : []),
        onlyServer,
        command === "apply",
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
              const result = await applyGateway(
                s,
                cf,
                (message) => activity.message(message),
                undefined,
                { ...process.env, ...secrets },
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
