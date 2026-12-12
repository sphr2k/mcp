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

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Workers' fetch does not support `redirect: "error"`, so requests use `manual` and a
 * redirect fails here instead of being followed with our credentials.
 */
export function withoutRedirects(fetcher: Fetch): Fetch {
  return async (url, init) => {
    const response = await fetcher(url, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      throw new Error("Unexpected redirect from " + new URL(url).host);
    }
    return response;
  };
}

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
  // The caller passes the Google access token from the verified grant; it is never logged.
  return async function call(
    token: string,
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
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error(
        "Gmail could not be reached. Check the filter list before repeating a change.",
      );
    }
    if (!response.ok) {
      if (response.status === 401)
        throw new Error(
          "Google access expired or was revoked. Reconnect the Gmail Filters connector.",
        );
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
