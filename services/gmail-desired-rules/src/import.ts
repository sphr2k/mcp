import { Firestore } from "@google-cloud/firestore";
import { readFile } from "node:fs/promises";
import { fileHash } from "./artifact.ts";
import { readRules, record } from "./rules.ts";
import { firestoreStore } from "./store.ts";

const [rulesPath, managedPath, deployPath] = process.argv.slice(2);
if (!rulesPath || !managedPath || !deployPath) {
  throw new Error("Usage: node src/import.ts RULES_YAML MANAGED_JSON DEPLOY_JSON");
}
const [yaml, managedText, deployText] = await Promise.all(
  [rulesPath, managedPath, deployPath].map((path) => readFile(path, "utf8")),
);
readRules(yaml);
const managed: unknown = JSON.parse(managedText);
const deploy: unknown = JSON.parse(deployText);
if (!Array.isArray(managed) || !managed.every((entry) => typeof entry === "string")) {
  throw new Error("Invalid gmctl managed.json.");
}
const hashes = record(deploy) && record(deploy.lastPush) ? deploy.lastPush.files : undefined;
if (
  !record(hashes) ||
  !Object.keys(hashes).length ||
  !Object.values(hashes).every(
    (digest) => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest),
  )
) {
  throw new Error("Invalid gmctl deploy.json script checksums.");
}
const revision = await firestoreStore(new Firestore()).init(
  yaml,
  managed,
  fileHash(hashes as Record<string, string>),
);
console.log("Imported revision " + revision);
