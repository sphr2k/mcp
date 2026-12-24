import { defineConfig } from "cf/config";
import { defaults } from "../defaults.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    ...defaults,
    name: "imtakt-plus",
    entrypoint,
  },
});
