import { defineConfig } from "cf/config";
import { defaults } from "../defaults.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    ...defaults,
    name: "gmail-filters",
    entrypoint,
    compatibilityFlags: [...defaults.compatibilityFlags, "global_fetch_strictly_public"],
  },
});
