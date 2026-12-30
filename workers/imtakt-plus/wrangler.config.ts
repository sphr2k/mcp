import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  // Fetches the pinned station index.
  build: { command: "bun stations-assets.ts" },
  assetsDirectory: "assets",
});
