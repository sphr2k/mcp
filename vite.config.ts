import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

const ignored = [
  "vendor/**",
  "workers/*/vendor/**",
  ".cloudflare/**",
  ".wrangler/**",
  ".wrangler-build/**",
  ".mcp-gateway/**",
];

export default defineConfig({
  plugins: [cloudflare()],
  lint: { ignorePatterns: ignored },
  fmt: { ignorePatterns: ignored },
});
