import { readFile } from "node:fs/promises";
import { compile, desiredFilters } from "./core/rules.ts";
import { readRules, sha } from "./rules.ts";

export interface ScriptFile {
  name: string;
  type: "SERVER_JS" | "JSON" | "HTML";
  source: string;
}

export const fileHash = (hashes: Record<string, string>) =>
  sha(JSON.stringify(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b))));

export const scriptHash = (files: ScriptFile[]) =>
  fileHash(Object.fromEntries(files.map(({ name, source }) => [name, sha(source)])));

export function yamlFromScript(files: ScriptFile[]): string {
  const source = files.find((file) => file.name === "RulesYaml" && file.type === "HTML")?.source;
  const match = /^<!-- rules.yaml sha256=([a-f0-9]{64})\n([A-Za-z0-9+/=]+)\n-->\n?$/.exec(
    source ?? "",
  );
  if (!match) throw new Error("Missing Apps Script YAML backup.");
  const yaml = Buffer.from(match[2], "base64").toString("utf8");
  if (sha(yaml) !== match[1]) throw new Error("Apps Script YAML checksum mismatch.");
  return yaml;
}

const manifest = {
  timeZone: "Europe/Berlin",
  exceptionLogging: "STACKDRIVER",
  runtimeVersion: "V8",
  dependencies: {
    enabledAdvancedServices: [{ userSymbol: "Gmail", serviceId: "gmail", version: "v1" }],
  },
  oauthScopes: [
    "https://www.googleapis.com/auth/gmail.settings.basic",
    "https://www.googleapis.com/auth/gmail.labels",
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/script.scriptapp",
  ],
};

const config = {
  DRY_RUN: true,
  SYNC_MODE: "PLAN",
  TRIGGER_HOUR: 4,
  MAX_TRASH_PER_RUN: 200,
  EXPLAIN_RULE: "",
  VERBOSE: false,
  LOOKBACK_DAYS: 7,
};

const entries = [
  "daily",
  "setup",
  "teardown",
  "planNow",
  "planVerbose",
  "explainRule",
  "backupInfo",
];
const forbidden =
  /Filters\.(create|remove|delete)|Labels\.(create|update|patch|remove|delete)|Messages\.(delete|batchDelete|batchModify|modify|send|insert|import)|Threads\.(trash|delete|modify)|Drafts\.|forwardingAddresses|UrlFetchApp|MailApp|GmailApp/;

export async function makeArtifact(
  yaml: string,
  built: string,
  addresses: string[],
): Promise<ScriptFile[]> {
  const js = await readFile(new URL("../dist/gas.js", import.meta.url), "utf8");
  if (forbidden.test(js)) throw new Error("Apps Script bundle contains a forbidden write.");
  const { st } = readRules(yaml);
  const yamlSha = sha(yaml);
  const rules = compile(st, {
    commit: yamlSha,
    yamlSha,
    managedSha: desiredFilters(st).map(({ fp }) => sha(fp)),
    built,
  });
  const code = [
    "// Generated from the published rules.yaml.",
    "var CONFIG = " + JSON.stringify(config) + ";",
    "var BUILD = " + JSON.stringify({ commit: yamlSha, built, yaml_sha256: yamlSha }) + ";",
    "var TTL_SELF_ADDRESSES = " + JSON.stringify(addresses) + ";",
    "var RULES = " + JSON.stringify(rules) + ";",
    "var GM = {};",
    js.trim(),
    ...entries.map((name) => "function " + name + "(a) { return GM." + name + "(a); }"),
    "",
  ].join("\n");
  return [
    { name: "Code", type: "SERVER_JS", source: code },
    { name: "appsscript", type: "JSON", source: JSON.stringify(manifest, null, 2) + "\n" },
    {
      name: "RulesYaml",
      type: "HTML",
      source:
        "<!-- rules.yaml sha256=" +
        yamlSha +
        "\n" +
        Buffer.from(yaml).toString("base64") +
        "\n-->\n",
    },
  ];
}
