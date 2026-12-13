import { generateOpenApiServer } from "../../scripts/generate-openapi-worker.ts";

generateOpenApiServer({
  workerDir: import.meta.dir,
  openapi: "../../services/gmail-desired-rules/openapi.yaml",
  serverName: "gmail_desired_rules",
  envInterface: "DesiredRulesEnv",
  dispatchModule: "../api.js",
});
