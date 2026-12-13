// Prepare a Google projects.updateContent request from a private export and recovered YAML.
import { readFile, writeFile } from "node:fs/promises";
import { projectFiles, type ScriptFile } from "./src/desired-rules/project";

const [contentPath, yamlPath, outputPath] = process.argv.slice(2);
if (!contentPath || !yamlPath || !outputPath) {
  throw new Error(
    "Usage: bun migrate-desired-rules.ts PROJECT_CONTENT_JSON RULES_YAML OUTPUT_JSON",
  );
}
const content = JSON.parse(await readFile(contentPath, "utf8")) as { files: ScriptFile[] };
const files = content.files.map(({ name, type, source }) => ({ name, type, source }));
const yaml = await readFile(yamlPath, "utf8");
const out = projectFiles(files, yaml, new Date().toISOString(), true);
await writeFile(outputPath, JSON.stringify({ files: out }, null, 2) + "\n", {
  flag: "wx",
  mode: 0o600,
});
