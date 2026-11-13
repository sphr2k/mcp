import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

const ignored = [
  "vendor/**",
  "workers/*/vendor/**",
  "workers/offers-python/upstreams/**",
  "workers/offers-python/src/vendor/**",
  "workers/offers-python/python_modules/**",
  "workers/offers-python/pylock.toml",
  "workers/offers-python/uv.lock",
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
