import { createGmailClient, withoutRedirects } from "./gmail";
import { toolDefinitionMap } from "./generated/tools";
import { replaceFilter } from "./replace";

export interface GmailEnv {
  /** The Google access token of the verified grant (security scheme `google`); never logged. */
  GOOGLE_TOKEN?: string;
}

const filters = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters";
const driveFiles = "https://www.googleapis.com/drive/v3/files";
const send = withoutRedirects((input, options) => fetch(input, options));

const gmailBase = "https://gmail.googleapis.com/gmail/v1"; // the spec's root server
const segment = "[A-Za-z0-9_-]+"; // every path parameter in openapi.yaml has this pattern
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The calls the generated server may make, derived from its tool definitions
 * (so from openapi.yaml): method, server and path template, and the declared
 * query parameters. Anything else is refused.
 */
const routes = [...toolDefinitionMap.values()].map((tool) => ({
  method: tool.method.toUpperCase(),
  path: new RegExp(
    "^" +
      escapeRegExp((tool.serverUrl ?? gmailBase) + tool.pathTemplate).replace(
        /\\\{[^}]+\\\}/g,
        segment,
      ) +
      "$",
  ),
  query: tool.executionParameters.filter((p) => p.in === "query").map((p) => p.name),
}));

function unsupported(): Response {
  return new Response("Unsupported Google API operation.", { status: 400 });
}

/**
 * Outbound hook of the generated MCP server. The generated code has already
 * validated the arguments against openapi.yaml and added the Google bearer
 * token. Allowed operations pass through unchanged, except two that have no
 * single Google counterpart: `PUT /filters/{id}` runs the create, read-back
 * and delete sequence, and the Drive file list is fixed to Apps Script
 * metadata (no other files, no content).
 */
export async function dispatch(_env: GmailEnv, url: URL, init: RequestInit): Promise<Response> {
  const path = url.origin + url.pathname.replaceAll("%3A", ":");
  const method = (init.method ?? "GET").toUpperCase();
  const route = routes.find((r) => r.path.test(path) && r.method === method);
  if (!route) return unsupported();
  if ([...url.searchParams.keys()].some((key) => !route.query.includes(key))) return unsupported();

  if (path === driveFiles) {
    const list = new URL(driveFiles);
    list.search = new URLSearchParams({
      q: "mimeType='application/vnd.google-apps.script' and trashed=false",
      fields: "files(id,name,modifiedTime),nextPageToken",
      orderBy: "modifiedTime desc",
      pageSize: "100",
    }).toString();
    return send(list.toString(), init);
  }
  if (!path.startsWith(filters) || method !== "PUT") return send(path + url.search, init);

  try {
    const token = /^Bearer (\S+)$/.exec(new Headers(init.headers).get("authorization") ?? "")?.[1];
    if (!token) throw new Error("Google access is missing. Reconnect the Gmail Filters connector.");
    const filterId = decodeURIComponent(path.slice(filters.length + 1));
    const body = JSON.parse(String(init.body));
    return Response.json(await replaceFilter(createGmailClient(send), token, filterId, body));
  } catch (error) {
    // Messages from the Gmail client and replace are written for the user and carry no secrets.
    return new Response(error instanceof Error ? error.message : "Gmail filter request failed.", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}
