const tokenUrl = "https://oauth2.googleapis.com/token";
const filtersUrl = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters";
const filterId = /^[A-Za-z0-9_-]+$/;
const customLabel = /^Label_[A-Za-z0-9_-]+$/;
const systemLabels = new Set([
  "INBOX",
  "UNREAD",
  "STARRED",
  "IMPORTANT",
  "SPAM",
  "CATEGORY_PERSONAL",
  "CATEGORY_SOCIAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES",
  "CATEGORY_FORUMS",
]);

export interface Env {
  GMAIL_OAUTH_CLIENT_ID?: string;
  GMAIL_OAUTH_CLIENT_SECRET?: string;
  GMAIL_OAUTH_REFRESH_TOKEN?: string;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function validateLabels(body: unknown): void {
  // The tool validates the full OpenAPI input before calling this boundary.
  const action = (body as { action: Record<string, string[]> }).action;
  const labels = [...(action.addLabelIds ?? []), ...(action.removeLabelIds ?? [])];
  if (
    !labels.length ||
    labels.some((label) => !systemLabels.has(label) && !customLabel.test(label))
  ) {
    throw new Error(
      "Provide at least one supported system or custom label ID. TRASH is not supported.",
    );
  }
}

export function createGmailClient(fetcher: Fetch = fetch) {
  // Cache only the latest bindings in this isolate, never across credential changes.
  let cached: { key: string; value: Promise<{ token: string; expires: number }> } | undefined;

  async function accessToken(env: Env) {
    const { GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET, GMAIL_OAUTH_REFRESH_TOKEN } = env;
    if (!GMAIL_OAUTH_CLIENT_ID || !GMAIL_OAUTH_CLIENT_SECRET || !GMAIL_OAUTH_REFRESH_TOKEN) {
      throw new Error("Google OAuth is not configured for this worker.");
    }
    const key = JSON.stringify([
      GMAIL_OAUTH_CLIENT_ID,
      GMAIL_OAUTH_CLIENT_SECRET,
      GMAIL_OAUTH_REFRESH_TOKEN,
    ]);
    const prior = cached?.key === key ? cached : undefined;
    if (prior) {
      const value = await prior.value;
      if (value.expires > Date.now()) return value.token;
      if (cached !== prior && cached?.key === key) return (await cached.value).token;
    }
    const entry = {
      key,
      value: (async () => {
        try {
          const r = await fetcher(tokenUrl, {
            method: "POST",
            body: new URLSearchParams({
              client_id: GMAIL_OAUTH_CLIENT_ID,
              client_secret: GMAIL_OAUTH_CLIENT_SECRET,
              refresh_token: GMAIL_OAUTH_REFRESH_TOKEN,
              grant_type: "refresh_token",
            }),
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          });
          if (!r.ok) throw new Error();
          const result = (await r.json()) as {
            access_token?: unknown;
            token_type?: unknown;
            expires_in?: unknown;
          };
          if (
            typeof result.access_token !== "string" ||
            !/^[\x21-\x7e]+$/.test(result.access_token) ||
            typeof result.token_type !== "string" ||
            result.token_type.toLowerCase() !== "bearer" ||
            typeof result.expires_in !== "number" ||
            !Number.isFinite(result.expires_in) ||
            result.expires_in <= 0
          ) {
            throw new Error();
          }
          return {
            token: result.access_token,
            expires: Date.now() + Math.max(0, Math.min(3600, result.expires_in) - 60) * 1000,
          };
        } catch {
          throw new Error("Google OAuth refresh failed. Check or renew the worker authorization.");
        }
      })(),
    };
    cached = entry;
    try {
      return (await entry.value).token;
    } catch (error) {
      if (cached === entry) cached = undefined;
      throw error;
    }
  }

  return async function call(
    env: Env,
    method: "GET" | "POST" | "DELETE",
    id?: string,
    body?: unknown,
  ) {
    if (
      (id !== undefined && !filterId.test(id)) ||
      (method === "DELETE" && !id) ||
      (method === "POST" && id !== undefined) ||
      (method !== "POST" && body !== undefined)
    ) {
      throw new Error("Invalid Gmail filter operation.");
    }
    if (method === "POST") validateLabels(body);
    const token = await accessToken(env);
    let response: Response;
    try {
      response = await fetcher(id ? filtersUrl + "/" + encodeURIComponent(id) : filtersUrl, {
        method,
        headers: {
          authorization: "Bearer " + token,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error(
        "Gmail could not be reached. Check the filter list before repeating a change.",
      );
    }
    if (!response.ok) {
      if (
        response.status === 401 &&
        cached?.key ===
          JSON.stringify([
            env.GMAIL_OAUTH_CLIENT_ID,
            env.GMAIL_OAUTH_CLIENT_SECRET,
            env.GMAIL_OAUTH_REFRESH_TOKEN,
          ])
      ) {
        const previous = cached;
        if ((await previous.value).token === token && cached === previous) cached = undefined;
      }
      throw new Error("Gmail filter request failed (HTTP " + response.status + ").");
    }
    if (response.status === 204 || method === "DELETE") return { deleted: id };
    try {
      const data: unknown = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
      return data as Record<string, unknown>;
    } catch {
      throw new Error(
        "Gmail returned an unexpected response. Check the filter list before repeating a change.",
      );
    }
  };
}
