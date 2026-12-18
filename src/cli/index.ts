#!/usr/bin/env bun
import { createRuntime, isUserCancelled, writeJsonResult } from "@sphr2k/clackcli";
import { loadConfig } from "./config";
import { diagnosticView, validationView, writeView } from "./views";
import { addServer } from "./add";

const runtime = createRuntime();
const args = process.argv.slice(2);
const command = args.shift() || "help";
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const configFile = value("--config") || "config/portal.yaml";
const json = args.includes("--json");
const usage = "Usage: bun run gateway <add|validate> [--config FILE] [--json]\n";

try {
  if (!["add", "validate"].includes(command)) {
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
    const { config } = loadConfig(configFile);
    if (command === "add") {
      if (json) throw new Error("gateway add is interactive and does not support --json");
      const added = await addServer(runtime, configFile, value("--model") || "gpt-6.1-terra");
      if (added)
        writeView(runtime, {
          title: "MCP server added",
          summary: { assessment: "ok", label: `${added.id} saved` },
          sections: [
            {
              title: "Next",
              rows: [
                {
                  kind: "fact",
                  label: "Review",
                  value: "Run bun run gateway validate and bun run check",
                },
              ],
            },
          ],
        });
    } else {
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
