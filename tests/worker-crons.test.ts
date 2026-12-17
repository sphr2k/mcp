import { expect, test } from "bun:test";
import { loadConfig, schema } from "../src/cli/config";

const portal = {
  id: "mcp",
  name: "MCP",
  hostname: "mcp.example.com",
  workersDevSubdomain: "example",
};
const worker = (crons?: string[]) => ({
  id: "scheduled",
  name: "Scheduled",
  source: { type: "local", path: "../workers/scheduled" },
  worker: {
    name: "mcp-scheduled",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-12",
    ...(crons ? { crons } : {}),
  },
  auth: { type: "oauth" },
});
const parse = (crons?: string[]) =>
  schema.safeParse({ version: 2, portal, servers: [], workers: [worker(crons)] });

test("a Worker can declare cron triggers", () => {
  const result = parse(["0 5 * * MON", "*/15 * * * *"]);
  expect(result.success).toBe(true);
  expect(result.data?.workers[0].worker.crons).toEqual(["0 5 * * MON", "*/15 * * * *"]);
  expect(parse().success).toBe(true);
});

test("malformed, duplicate and excess cron triggers are rejected", () => {
  expect(parse(["0 5 * *"]).success).toBe(false);
  expect(parse(["0 5 * * * *"]).success).toBe(false);
  expect(parse(["0 5; rm * * *"]).success).toBe(false);
  expect(parse(["0 5 * * *", "0 5 * * *"]).success).toBe(false);
  expect(parse(Array.from({ length: 6 }, (_, i) => `${i} 5 * * *`)).success).toBe(false);
});

test("the repository schedules the Pocket Casts history export", () => {
  const { config } = loadConfig("config/build.yaml");
  const server = config.servers.find(({ id }) => id === "pocket-casts");
  expect(server?.deployment === "managed" && server.worker.crons).toEqual(["0 5 * * MON"]);
});
