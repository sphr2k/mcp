import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = import.meta.dir;
const scratch = mkdtempSync(join(tmpdir(), "pocket-casts-"));
try {
  const output = join(scratch, "mcp");
  execFileSync(
    "bun",
    [
      join(root, "../../node_modules/openapi-mcp-generator/bin/openapi-mcp-generator.js"),
      "--input",
      join(root, "openapi.yaml"),
      "--output",
      output,
      "--transport",
      "cloudflare-worker",
      "--inbound-auth",
      "bearer",
    ],
    { stdio: "inherit" },
  );
  const generated = join(root, "src/generated");
  mkdirSync(generated, { recursive: true });
  for (const file of ["index.ts", "tools.ts", "upstream-auth.ts", "playground.ts"]) {
    let source = readFileSync(join(output, "src", file), "utf8");
    if (file === "index.ts") {
      const outbound = "const response = await fetch(url.toString(), {";
      if (source.split(outbound).length !== 2) throw new Error("Generator fetch hook changed");
      source =
        'import { dispatch, type HistoryEnv } from "../api.js";\n' +
        source
          .replace("export interface Env {", "export interface Env extends HistoryEnv {")
          .replace(outbound, "const response = await dispatch(env, url, {");
    }
    writeFileSync(join(generated, file), source);
  }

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
