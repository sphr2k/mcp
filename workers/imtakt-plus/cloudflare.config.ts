import { bindings, defineConfig } from "cf/config";
import { defaults } from "../defaults.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    ...defaults,
    name: "imtakt-plus",
    entrypoint,
    // The Worker checks the access. No asset may be served without it.
    assets: { runWorkerFirst: true },
    env: { ASSETS: bindings.assets() },
  },
});
