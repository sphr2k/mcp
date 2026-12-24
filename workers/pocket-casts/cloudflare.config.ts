import { defineConfig, exports } from "cf/config";
import { defaults } from "../defaults.ts";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    ...defaults,
    name: "pocket-casts",
    entrypoint,
    exports: { TranscriptIndex: exports.durableObject({ storage: "sqlite" }) },
  },
});
