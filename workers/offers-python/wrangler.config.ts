import { defineWranglerConfig } from "wrangler/experimental-config";

// Fetches the pinned upstream integrations and the locked Pyodide packages.
export default defineWranglerConfig({
  build: { command: "bun upstreams.ts && uv run --locked pywrangler sync" },
  // The licenses of the vendored integrations ship with them.
  rules: [{ type: "Data", globs: ["vendor/*/LICENSE"], fallthrough: true }],
});
