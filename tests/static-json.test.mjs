import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inlineStaticJsonRequires } from "../scripts/vite-static-json.mjs";

test("inlines only static project JSON read through imported createRequire", () => {
  const temporary = mkdtempSync(join(tmpdir(), "static-json-test-"));
  const root = join(temporary, "project");
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
    writeFileSync(join(temporary, "outside.json"), "{}");
    const plugin = inlineStaticJsonRequires(root);
    const code =
      'import { createRequire as requireHere } from "node:module";\nexport const version = requireHere(import.meta.url)("../package.json").version;';
    writeFileSync(join(root, "src/version.ts"), code);
    writeFileSync(join(root, "src/other.ts"), "");
    writeFileSync(join(root, "src/escape.ts"), "");
    const result = plugin.transform(code, join(root, "src/version.ts"));
    expect(result.code).toContain('{"version":"1.2.3"}.version');
    const assigned =
      'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); export const version = require("../package.json").version;';
    const transformed = plugin.transform(assigned, join(root, "src/version.ts"));
    expect(transformed.code).toContain('{"version":"1.2.3"}.version');
    expect(transformed.code).not.toContain("createRequire(import.meta.url)");
    expect(
      plugin.transform(assigned + " require(dynamicPath);", join(root, "src/version.ts")),
    ).toBeNull();
    expect(
      plugin.transform(
        'const createRequire = x => x; createRequire(import.meta.url)("../package.json")',
        join(root, "src/other.ts"),
      ),
    ).toBeNull();
    expect(() =>
      plugin.transform(
        'import { createRequire } from "node:module"; createRequire(import.meta.url)("../../outside.json")',
        join(root, "src/escape.ts"),
      ),
    ).toThrow();
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
