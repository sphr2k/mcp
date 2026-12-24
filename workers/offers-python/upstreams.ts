/**
 * Build-time materialization of Git-pinned FaserF integrations for Pyodide.
 * No upstream source is checked into this repository or modified.
 * The submodule Gitlinks are the lockfile. Refuse mismatched or dirty trees.
 * src/vendor is ignored and disposable.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const python = join(root, "workers/offers-python");
const out = join(python, "src/vendor");
// Only the client, coordinator and their plain-Python helpers are staged;
// Home Assistant platform files (sensor, config_flow, ...) are not.
const shared = ["api.py", "coordinator.py", "const.py"];
const integrations = [
  { repo: "ha-edeka", module: "edeka", files: shared },
  { repo: "ha-lidl", module: "lidl", files: [...shared, "coupons.py"] },
  { repo: "ha-aldi", module: "aldi", files: [...shared, "nord_parser.py"] },
  { repo: "ha-rewe", module: "rewe", files: shared },
  { repo: "ha-grocery-deals", module: "grocery_deals", files: shared },
];

execFileSync(
  "git",
  [
    "submodule",
    "update",
    "--init",
    "--recursive",
    "--",
    ...integrations.map((item) => "workers/offers-python/upstreams/" + item.repo),
  ],
  { cwd: root, stdio: "inherit" },
);

const prepared: { module: string; revision: string }[] = [];
for (const item of integrations) {
  const rel = "workers/offers-python/upstreams/" + item.repo;
  const checkout = join(root, rel);
  const source = join(checkout, "custom_components", item.module);
  const expectedEntry = execFileSync("git", ["ls-files", "--stage", "--", rel], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const match = expectedEntry.match(/^160000 ([0-9a-f]{40}) 0\t/);
  if (!match) throw new Error("Submodule Gitlink missing: " + rel);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim();
  if (revision !== match[1]) throw new Error("Submodule revision drift: " + rel);
  if (
    execFileSync("git", ["status", "--porcelain"], {
      cwd: checkout,
      encoding: "utf8",
    }).trim()
  )
    throw new Error("Dirty upstream tree: " + rel);
  if (!existsSync(source)) throw new Error("Missing upstream package: " + source);
  prepared.push({ module: item.module, revision });
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "__init__.py"), "");
for (const item of integrations) {
  const dest = join(out, item.module);
  mkdirSync(dest, { recursive: true });
  // The upstream package __init__.py is Home Assistant's app registration hook.
  writeFileSync(join(dest, "__init__.py"), "");
  const source = join(python, "upstreams", item.repo, "custom_components", item.module);
  for (const filename of item.files) {
    const file = join(source, filename);
    if (existsSync(file)) cpSync(file, join(dest, filename));
  }
  // Include each upstream MIT license in the generated distribution artifact.
  const license = join(python, "upstreams", item.repo, "LICENSE");
  if (existsSync(license)) cpSync(license, join(dest, "LICENSE"));
  if (item.module === "rewe") {
    const certs = join(source, "certs");
    if (existsSync(certs)) cpSync(certs, join(dest, "certs"), { recursive: true });
  }
}
console.log(JSON.stringify({ upstreams: prepared, stagedAt: relative(root, out) }));
