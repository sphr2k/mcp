/**
 * Regenerates the MCP server in src/generated with the repository-pinned
 * openapi-mcp-generator from openapi.yaml, the pinned snapshot of DHL's
 * official "Unified Shipment Tracking API" v1.5.8 (OpenAPI 3.0.0).
 *
 * Source: https://developer.dhl.com/sites/default/files/2026-08/track_v1.5.8.yaml
 * (linked from https://developer.dhl.com/tracking). Retrieved 2026-12-12 and
 * committed unchanged. Outbound calls are routed to dispatch() in src/api.ts.
 * src/gateway.ts is hand-written and not touched.
 */
import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";
import { DHL_API_BASE } from "./src/api.ts";

generateOpenApiServer({
  workerDir: import.meta.dir,
  serverName: "dhl",
  // The spec lists the sandbox first; the Worker always calls production.
  baseUrl: DHL_API_BASE,
  envInterface: "DhlEnv",
  dispatchModule: "../api.js",
});
