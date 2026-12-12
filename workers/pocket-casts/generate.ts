import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";

const root = import.meta.dir;
const generated = generateOpenApiServer({
  workerDir: root,
  serverName: "pocket-casts",
  envInterface: "HistoryEnv",
  dispatchModule: "../api.js",
});
const scratch = mkdtempSync(join(tmpdir(), "pocket-casts-"));
try {
  const revision = "96e4f160df6b35129888e15aa0803c3384cfe318";
  const schema = await fetch(
    `https://raw.githubusercontent.com/Automattic/pocket-casts-android/${revision}/modules/services/protobuf/src/main/proto/sync_api.proto`,
  );
  if (!schema.ok) throw new Error("Pocket Casts schema download failed");
  const bytes = await schema.arrayBuffer();
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (hash !== "1eed40d065f89ced4e3a1d5d698904693b398bb2d13ed0b2e7c99bc52818e5e7") {
    throw new Error("Pocket Casts schema checksum mismatch");
  }
  const proto = join(scratch, "sync_api.proto");
  await Bun.write(proto, bytes);
  execFileSync("protoc", [
    `--plugin=protoc-gen-es=${root}/node_modules/.bin/protoc-gen-es`,
    `--proto_path=${scratch}`,
    `--es_out=${generated}`,
    "--es_opt=target=ts",
    proto,
  ]);
  execFileSync(join(root, "../../node_modules/.bin/vp"), ["fmt", generated], {
    cwd: join(root, "../.."),
    stdio: "inherit",
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
