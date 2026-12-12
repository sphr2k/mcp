/**
 * CI on main: build every Worker artifact that GHCR does not have yet and push
 * each as an OCI artifact tagged with its build-store key. Plans then reuse
 * them. Needs ORAS and a token with packages: write.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Artifact, buildWorkers } from "./build-workers";
import { ghcrStore, githubToken, mediaType, repository } from "./worker-registry";

const root = resolve(import.meta.dir, "..");
const token = githubToken();
if (!token) throw new Error("A GitHub token with packages: write is required");
execFileSync("oras", ["login", "ghcr.io", "--username", "token", "--password-stdin"], {
  input: token,
  stdio: ["pipe", "ignore", "inherit"],
});

const built: [string, Artifact][] = [];
await buildWorkers(root, {
  remote: ghcrStore(token),
  onBuilt: (key, artifact) => built.push([key, artifact]),
  log: (line) => console.log(line),
});

const dir = mkdtempSync(join(tmpdir(), "worker-releases-"));
try {
  for (const [key, artifact] of built) {
    writeFileSync(
      join(dir, key + ".json.zst"),
      Bun.zstdCompressSync(JSON.stringify(artifact), { level: 19 }),
    );
    execFileSync(
      "oras",
      [
        "push",
        `ghcr.io/${repository}:${key}`,
        "--artifact-type",
        "application/vnd.mcp-gateway.worker-release.v1",
        "--annotation",
        "org.opencontainers.image.source=https://github.com/sphr2k/mcp-gateway",
        `${key}.json.zst:${mediaType}`,
      ],
      { cwd: dir, stdio: ["ignore", "ignore", "inherit"] },
    );
    console.log(`Published ${key}`);
  }
  console.log(`Published ${built.length} new Worker artifacts`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
