/**
 * Regenerates the MCP server in src/generated from openapi.yaml with the
 * repository-pinned openapi-mcp-generator. MediathekViewWeb publishes no OpenAPI
 * description, so openapi.yaml is written here: it describes the tools, and
 * dispatch() in src/api.ts turns their calls into upstream requests.
 */
import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";

generateOpenApiServer({
  workerDir: import.meta.dir,
  serverName: "mediathek",
  envInterface: "MediathekEnv",
  dispatchModule: "../api.js",
  outputSchema: true,
});
