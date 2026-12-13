import type { Fetch } from "../gmail";
import { backfill } from "./backfill";
import { googleApi, googleRequest } from "./google";
import { mailApi, triage } from "./mail";
import { previews, previewTokens } from "./preview";
import { record, RequestError } from "./rules";
import { desiredRules } from "./service";
import { ttlTools } from "./ttl";

export const desiredRulesOrigin = "https://gmail-desired-rules.invalid";
export const desiredRulesFetch = Symbol("desiredRulesFetch");

export interface DesiredRulesConfig {
  GMAIL_RULES_OWNER?: string;
  GMAIL_RULES_SCRIPT_ID?: string;
  GMAIL_RULES_PREVIEW_KEY?: string;
  GMAIL_RULES_MAIL_TOOLS?: string;
  GMAIL_RULES_LOG_PROJECT?: string;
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
  const google = googleApi(send, token, scriptId);
  const service = desiredRules(google, previews(secret, scriptId, owner));
  const postBody = () =>
    init.body === undefined ? {} : (JSON.parse(String(init.body)) as unknown);
  const previewId = () => {
    const body = postBody();
    if (!record(body) || typeof body.preview_id !== "string") {
      throw new RequestError(400, "A preview_id is required.");
    }
    return body.preview_id;
  };
  try {
    if (init.method === "GET" && url.pathname === "/rules") return reply(await service.read());
    const name = /^\/rules\/([^/]+)$/.exec(url.pathname);
    if (init.method === "GET" && name)
      return reply(await service.read(decodeURIComponent(name[1])));
    if (init.method === "POST" && url.pathname === "/preview")
      return reply(await service.preview(postBody()));
    if (init.method === "POST" && url.pathname === "/publish")
      return reply(await service.publish(postBody()));
    if (url.pathname === "/labels" && init.method === "GET") {
      return reply({
        labels: (await mailApi(send, token).labels()).map(({ name, id, type }) => ({
          name,
          id,
          type,
        })),
      });
    }
    if (/^\/(backfill\/|messages\/)/.test(url.pathname) && init.method === "POST") {
      if (env.GMAIL_RULES_MAIL_TOOLS !== "true") {
        return reply({ error: "Gmail message tools are not enabled for this connector." }, 503);
      }
      const mail = mailApi(send, token);
      const scans = backfill(google, mail, previewTokens(secret, scriptId, owner, "backfill"));
      const messages = triage(mail, previewTokens(secret, scriptId, owner, "messages"));
      if (url.pathname === "/backfill/preview") return reply(await scans.preview(postBody()));
      if (url.pathname === "/backfill/publish") return reply(await scans.publish(previewId()));
      if (url.pathname === "/messages/list") return reply(await messages.list(postBody()));
      if (url.pathname === "/messages/labels") return reply(await messages.modify(postBody()));
    }
    const ttl = ttlTools(
      google,
      previewTokens(secret, scriptId, owner, "ttl"),
      googleRequest(send, token),
      scriptId,
      env.GMAIL_RULES_LOG_PROJECT,
    );
    if (url.pathname === "/ttl" && init.method === "GET") return reply(await ttl.read());
    if (url.pathname === "/ttl/preview" && init.method === "POST")
      return reply(await ttl.preview(postBody()));
    if (url.pathname === "/ttl/publish" && init.method === "POST")
      return reply(await ttl.publish(previewId()));
    if (url.pathname === "/ttl/runs" && init.method === "POST") {
      const body = postBody();
      const limit = record(body) ? (body.limit ?? 10) : null;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new RequestError(400, "Limit must be between 1 and 50.");
      }
      return reply(await ttl.runs(limit));
    }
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
