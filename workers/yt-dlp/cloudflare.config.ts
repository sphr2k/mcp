import { defineConfig, defineContainer, exports } from "cf/config";
import { defaults } from "../defaults.ts";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

// The release carries the image from docker-bake.hcl. This one is for `cf dev`.
const container = defineContainer({
  name: "yt-dlp",
  image: { dockerfile: "./Dockerfile" },
  instanceType: "lite",
});

export default defineConfig({
  containers: [container],
  worker: {
    ...defaults,
    name: "yt-dlp",
    entrypoint,
    exports: { YtDlpContainer: exports.durableObject({ storage: "sqlite", container }) },
  },
});
