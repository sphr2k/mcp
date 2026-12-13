import type { Fetch } from "../gmail";
import { googleApi } from "./google";
import { previews } from "./preview";
import { RequestError } from "./rules";
import { desiredRules } from "./service";

export const desiredRulesOrigin = "https://gmail-desired-rules.invalid";
export const desiredRulesFetch = Symbol("desiredRulesFetch");

export interface DesiredRulesConfig {
  GMAIL_RULES_OWNER?: string;
  GMAIL_RULES_SCRIPT_ID?: string;
  GMAIL_RULES_PREVIEW_KEY?: string;
}

export async function dispatchDesired(
  send: Fetch,
  env: DesiredRulesConfig,
  email: string | undefined,
  token: string | undefined,
  url: URL,
  init: RequestInit,
): Promise<Response> {
  const reply = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { "cache-control": "no-store" } });
  const owner = env.GMAIL_RULES_OWNER?.toLowerCase();
  const scriptId = env.GMAIL_RULES_SCRIPT_ID;
  const secret = env.GMAIL_RULES_PREVIEW_KEY;
  if (!owner || !scriptId || !/^[A-Za-z0-9_-]+$/.test(scriptId) || !secret || secret.length < 32) {
    return reply({ error: "Gmail Desired Rules is not configured." }, 503);
  }
  if (!token || email?.toLowerCase() !== owner) {
    return reply({ error: "This account cannot manage the configured desired rules." }, 403);
  }
  if (url.search || url.hash || url.username || url.password)
    return reply({ error: "Invalid request." }, 400);
  const service = desiredRules(googleApi(send, token, scriptId), previews(secret, scriptId, owner));
  try {
    if (init.method === "GET" && url.pathname === "/rules") return reply(await service.read());
    const name = /^\/rules\/([^/]+)$/.exec(url.pathname);
    if (init.method === "GET" && name)
      return reply(await service.read(decodeURIComponent(name[1])));
    if (init.method === "POST" && url.pathname === "/preview")
      return reply(await service.preview(JSON.parse(String(init.body))));
    if (init.method === "POST" && url.pathname === "/publish")
      return reply(await service.publish(JSON.parse(String(init.body))));
    return reply({ error: "Not found." }, 404);
  } catch (error) {
    if (error instanceof RequestError) return reply({ error: error.message }, error.status);
    if (error instanceof SyntaxError || error instanceof URIError)
      return reply({ error: "Invalid request or project content." }, 400);
    return reply(
      {
        error:
          "Could not read or publish Gmail Desired Rules. Check Google authorization and try again.",
      },
      502,
    );
  }
}
