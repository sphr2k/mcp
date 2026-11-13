import worker from "./index";
export default {
  fetch(request: Request, env: Record<string, string>) {
    return worker.fetch(request, {
      ...env,
      MCP_AUTH_TOKEN: env.MCP_UPSTREAM_TOKEN,
      MCP_AUTH_TOKENS: undefined,
      MCP_PLAYGROUND: "off",
    });
  },
};
