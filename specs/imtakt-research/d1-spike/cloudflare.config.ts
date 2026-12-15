import { bindings, defineConfig } from "cf/config";

// Temporary #36 probe: deployed once, called, deleted again together with its database.
export default defineConfig({
  worker: {
    name: "imtakt-d1-probe-tmp",
    entrypoint: "./worker.mjs",
    compatibilityDate: "2026-12-01",
    env: {
      DB: bindings.d1({ id: "179dff92-b9b8-40b6-984c-29b63ca2edfb", name: "imtakt-d1-spike-tmp" }),
    },
  },
});
