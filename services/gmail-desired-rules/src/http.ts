import { timingSafeEqual } from "node:crypto";
import type { Google } from "./google.ts";
import { record, RequestError } from "./rules.ts";
import { desiredRules } from "./service.ts";
import type { Store } from "./store.ts";

const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });

async function body(request: Request) {
  try {
    return (await request.json()) as unknown;
  } catch {
    throw new RequestError(400, "Invalid JSON request.");
  }
}

export function handler(config: {
  token: string;
  store: Store;
  google: (signal: AbortSignal) => Google;
  selfAddresses: string[];
}) {
  const expected = Buffer.from("Bearer " + config.token);
  return async (request: Request): Promise<Response> => {
    const authorization = Buffer.from(request.headers.get("authorization") ?? "");
    if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
      return reply({ error: "Unauthorized." }, 401);
    }
    const { pathname, search } = new URL(request.url);
    if (search) return reply({ error: "Unexpected query parameters." }, 400);
    // Keep Google calls inside the shorter request budget even if the client disconnects.
    const rules = desiredRules(
      config.store,
      config.google(AbortSignal.timeout(90_000)),
      config.selfAddresses,
    );
    try {
      if (request.method === "GET" && pathname === "/rules") return reply(await rules.read());
      const name = /^\/rules\/([^/]+)$/.exec(pathname);
      if (request.method === "GET" && name)
        return reply(await rules.read(decodeURIComponent(name[1])));
      if (request.method === "POST" && pathname === "/preview")
        return reply(await rules.preview(await body(request)));
      if (request.method === "POST" && pathname === "/publish") {
        const input = await body(request);
        if (
          !record(input) ||
          Object.keys(input).length !== 1 ||
          typeof input.preview_id !== "string" ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.preview_id)
        ) {
          throw new RequestError(400, "A valid preview_id is required.");
        }
        return reply(await rules.publish(input.preview_id));
      }
      return reply({ error: "Not found." }, 404);
    } catch (error) {
      if (error instanceof RequestError) return reply({ error: error.message }, error.status);
      if (error instanceof URIError) return reply({ error: "Invalid rule name." }, 400);
      return reply({ error: "Could not read or publish Gmail Desired Rules." }, 502);
    }
  };
}
