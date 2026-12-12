import { toolDefinitionMap } from "./generated/tools.js";

/**
 * The DHL production tracking API: the generated server's base URL
 * (generate.ts passes it as --base-url) and the only upstream allowed here.
 */
export const DHL_API_BASE = "https://api-eu.dhl.com/track";

// No Worker configuration: the base URL is fixed above, the API key is a secret.
export type DhlEnv = Record<never, never>;

const timeoutMs = 10_000;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The calls the generated server may make, derived from its tool definitions
 * (so from openapi.yaml): method, the path template below the DHL tracking
 * base, and the declared query parameters. Anything else is refused.
 */
const routes = [...toolDefinitionMap.values()].map((tool) => ({
  method: tool.method.toUpperCase(),
  path: new RegExp("^" + escapeRegExp(tool.pathTemplate).replace(/\\\{[^}]+\\\}/g, "[^/]+") + "$"),
  query: tool.executionParameters.filter((p) => p.in === "query").map((p) => p.name),
}));

const allowedBase = new URL(DHL_API_BASE);

function refuse(): never {
  throw new Error("Unsupported DHL API request.");
}

/**
 * Outbound hook of the generated MCP server. The generated code has already
 * validated the arguments against openapi.yaml and added the DHL API key
 * header. Only the declared operations on the DHL API host pass; the call has
 * a 10 s timeout, is not retried, and a redirect is an error because it would
 * carry the API key to another location. Error messages carry no response
 * bodies, headers or secrets.
 */
export async function dispatch(_env: DhlEnv, url: URL, init: RequestInit): Promise<Response> {
  if (url.origin !== allowedBase.origin || url.username || url.password) refuse();
  if (!url.pathname.startsWith(allowedBase.pathname + "/")) refuse();
  const path = url.pathname.slice(allowedBase.pathname.length);
  const method = (init.method ?? "GET").toUpperCase();
  const route = routes.find((r) => r.method === method && r.path.test(path));
  if (!route) refuse();
  if ([...url.searchParams.keys()].some((key) => !route.query.includes(key))) refuse();

  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`DHL API returned an unexpected redirect (${response.status}).`);
  }
  return response;
}
