/**
 * Regenerates the MCP server in src/generated with the repository-pinned
 * openapi-mcp-generator from openapi.yaml, the pinned snapshot of DHL's
 * official "Unified Shipment Tracking API" v1.5.8 (OpenAPI 3.0.0).
 *
 * Source: https://developer.dhl.com/sites/default/files/2026-08/track_v1.5.8.yaml
 * (linked from https://developer.dhl.com/tracking). Retrieved 2026-12-12 and
 * committed unchanged. openapi.overlay.yaml renames the security scheme to DHL,
 * so the generated code reads the Worker secret DHL_API_KEY. Outbound calls are routed to dispatch() in src/api.ts.
 * src/gateway.ts is hand-written and not touched.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";
import { DHL_API_BASE } from "./src/api.ts";

const build = join(import.meta.dir, ".build");
mkdirSync(build, { recursive: true });
execFileSync(
  join(import.meta.dir, "node_modules/.bin/openapi-format"),
  [
    join(import.meta.dir, "openapi.yaml"),
    "--overlayFile",
    join(import.meta.dir, "openapi.overlay.yaml"),
    "-o",
    join(build, "openapi.yaml"),
    "--no-sort",
  ],
  { stdio: ["ignore", "ignore", "inherit"] },
);

generateOpenApiServer({
  workerDir: import.meta.dir,
  openapi: ".build/openapi.yaml",
  serverName: "dhl",
  // The spec lists the sandbox first; the Worker always calls production.
  baseUrl: DHL_API_BASE,
  envInterface: "DhlEnv",
  dispatchModule: "../api.js",
});

rmSync(build, { recursive: true, force: true });
