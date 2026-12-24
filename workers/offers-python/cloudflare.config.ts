import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.py" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "offers-python",
    entrypoint,
    compatibilityDate: "2026-12-12",
    compatibilityFlags: ["python_workers"],
  },
});
