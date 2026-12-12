import { createGmailClient, withoutRedirects } from "./gmail";
import { replaceFilter } from "./replace";

export interface GmailEnv {
  /** The Google access token of the verified grant (security scheme `google`); never logged. */
  GOOGLE_TOKEN?: string;
}

const filters = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters";
const send = withoutRedirects((input, options) => fetch(input, options));

/**
 * Outbound hook of the generated MCP server. The generated code has already
 * validated the arguments against openapi.yaml and added the Google bearer
 * token. Real Gmail operations pass through unchanged; `PUT /filters/{id}`
 * has no Gmail counterpart and runs the create, read-back and delete sequence.
 */
export async function dispatch(_env: GmailEnv, url: URL, init: RequestInit): Promise<Response> {
  const path = url.origin + url.pathname;
  if (url.search || (path !== filters && !path.startsWith(filters + "/")))
    return new Response("Unsupported Gmail operation.", { status: 400 });
  if ((init.method ?? "GET").toUpperCase() !== "PUT") return send(url.toString(), init);
  try {
    const token = /^Bearer (\S+)$/.exec(new Headers(init.headers).get("authorization") ?? "")?.[1];
    if (!token) throw new Error("Google access is missing. Reconnect the Gmail Filters connector.");
    const id = decodeURIComponent(path.slice(filters.length + 1));
    const body = JSON.parse(String(init.body));
    return Response.json(await replaceFilter(createGmailClient(send), token, id, body));
  } catch (error) {
    // Messages from the Gmail client and replace are written for the user and carry no secrets.
    return new Response(error instanceof Error ? error.message : "Gmail filter request failed.", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}
