import { toolDefinitionMap } from "./generated/tools.js";

export interface DesiredRulesEnv {
  API_BASE_URL?: string;
}

const routes = [...toolDefinitionMap.values()].map(({ method, pathTemplate }) => ({
  method: method.toUpperCase(),
  path: new RegExp("^" + pathTemplate.replace(/\{name\}/g, "[^/]+") + "$"),
}));

export async function dispatch(
  env: DesiredRulesEnv,
  url: URL,
  init: RequestInit,
): Promise<Response> {
  const upstream = new URL(env.API_BASE_URL ?? "https://gmail-desired-rules.example.invalid");
  if (
    upstream.protocol !== "https:" ||
    upstream.username ||
    upstream.password ||
    upstream.pathname !== "/" ||
    upstream.search ||
    upstream.hash ||
    url.origin !== upstream.origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !routes.some(
      ({ method, path }) => method === init.method?.toUpperCase() && path.test(url.pathname),
    )
  ) {
    throw new Error("Unsupported Gmail Desired Rules request.");
  }
  return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(100_000) });
}
