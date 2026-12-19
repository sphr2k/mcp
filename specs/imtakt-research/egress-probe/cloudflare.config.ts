import { defineConfig } from "cf/config";

// Temporary #36 probe: deployed once, called once, deleted again.
export default defineConfig({
  worker: {
    name: "imtakt-egress-probe-tmp",
    entrypoint: "./worker.mjs",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
  },
});
