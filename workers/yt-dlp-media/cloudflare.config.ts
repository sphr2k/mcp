import { defineConfig } from "cf/config";
import { defaults } from "../defaults.ts";
import * as entrypoint from "../yt-dlp/src/media.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    ...defaults,
    name: "yt-dlp-media",
    entrypoint,
  },
});
