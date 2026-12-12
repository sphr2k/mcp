// Fail on non-exact dependency versions and on shared packages whose versions differ
// between the root and the Workers. Workers are built from their own directory
// snapshot, so versions are aligned by this check instead of by a workspace.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadConfig } from "../src/cli/config.ts";

const root = join(import.meta.dir, "..");
const workersDir = join(root, "workers");
const sections = ["dependencies", "devDependencies", "optionalDependencies"] as const;
const exact = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// Sources pinned by content (a commit SHA or a tarball URL) are exact by construction.
const pinnedSource = /^github:[^#]+#[0-9a-f]{40}$/;

const files = [
  join(root, "package.json"),
  ...readdirSync(workersDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(workersDir, e.name, "package.json")))
    .map((e) => join(workersDir, e.name, "package.json"))
    .sort(),
];

const versions = new Map<string, Map<string, string[]>>();
const errors: string[] = [];

for (const file of files) {
  const rel = relative(root, file);
  const pkg = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, string>>;
  for (const section of sections) {
    for (const [name, version] of Object.entries(pkg[section] ?? {})) {
      if (!exact.test(version) && !pinnedSource.test(version)) {
        errors.push(`${name}: non-exact version "${version}" in ${rel} (${section})`);
      }
      const byVersion = versions.get(name) ?? new Map<string, string[]>();
      byVersion.set(version, [...(byVersion.get(version) ?? []), rel]);
      versions.set(name, byVersion);
    }
  }
}

for (const [name, byVersion] of [...versions].sort(([a], [b]) => a.localeCompare(b))) {
  if (byVersion.size < 2) continue;
  const detail = [...byVersion].map(([v, fs]) => `  ${v}: ${fs.join(", ")}`).join("\n");
  errors.push(`${name}: differing versions across package.json files\n${detail}`);
}

// Every Worker (managed and standalone) shares one compatibility date, so bumps happen together.
const { config } = loadConfig(join(root, "config/portal.yaml"));
const workerDates = new Map<string, string[]>();
for (const server of config.servers) {
  if (server.deployment !== "managed") continue;
  const date = String(server.worker.compatibilityDate);
  workerDates.set(date, [...(workerDates.get(date) ?? []), server.worker.name]);
}
for (const w of config.workers) {
  const date = String(w.worker.compatibilityDate);
  workerDates.set(date, [...(workerDates.get(date) ?? []), w.worker.name]);
}
if (workerDates.size > 1) {
  const detail = [...workerDates].map(([d, ws]) => `  ${d}: ${ws.join(", ")}`).join("\n");
  errors.push(`config/portal.yaml: Workers differ in compatibilityDate\n${detail}`);
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  console.error(
    `\ncheck-versions failed (${errors.length} problem${errors.length === 1 ? "" : "s"})`,
  );
  process.exit(1);
}
console.log(
  `check-versions: ${files.length} package.json files, all exact and aligned; ${workerDates.size} compatibility date`,
);
