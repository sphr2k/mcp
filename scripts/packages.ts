import { loadConfig } from "../src/cli/config.ts";

const { config } = loadConfig("./config/build.yaml");
const names = [
  ...config.servers.filter((server) => server.deployment === "managed"),
  ...config.workers,
].map(({ id }) => id);
console.log(JSON.stringify(names.sort()));
