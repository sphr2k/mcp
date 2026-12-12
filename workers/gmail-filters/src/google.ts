import type { Fetch } from "./gmail";

const authorizeUrl = "https://accounts.google.com/o/oauth2/v2/auth";
const tokenUrl = "https://oauth2.googleapis.com/token";
const userinfoUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const revokeUrl = "https://oauth2.googleapis.com/revoke";
export const gmailScope = "https://www.googleapis.com/auth/gmail.settings.basic";
/** Manage Apps Script projects and read their executions; list them through Drive metadata. */
export const appsScriptScopes = [
  "https://www.googleapis.com/auth/script.projects",
  "https://www.googleapis.com/auth/script.deployments",
  "https://www.googleapis.com/auth/script.processes",
  "https://www.googleapis.com/auth/drive.metadata.readonly",
];
const googleScope = /^https:\/\/(www\.googleapis\.com\/auth\/[a-z0-9._-]+|mail\.google\.com\/)$/;

export interface GoogleConfig {
  GOOGLE_OAUTH_CLIENT_ID: string;
  GOOGLE_OAUTH_CLIENT_SECRET: string;
  /**
   * Space-separated scopes that scripts run through run_apps_script_function use
   * (Apps Script's execution API needs every scope the script itself needs).
   */
  APPS_SCRIPT_RUN_SCOPES?: string;
}

/** Every scope the connector asks Google for. */
export function requestedScopes(config: GoogleConfig): string[] {
  const run = (config.APPS_SCRIPT_RUN_SCOPES ?? "").split(/\s+/).filter(Boolean);
  const invalid = run.find((scope) => !googleScope.test(scope));
  if (invalid) throw new Error("APPS_SCRIPT_RUN_SCOPES contains an invalid scope: " + invalid);
  return [...new Set(["openid", "email", gmailScope, ...appsScriptScopes, ...run])];
}

export interface GoogleTokens {
  accessToken: string;
  /** Absolute expiry in milliseconds since the epoch. */
  expiresAt: number;
  refreshToken?: string;
  scope: string[];
}

/** Google rejected the grant for good: revoked, expired, or the password changed. */
export class GoogleGrantError extends Error {}

export function googleAuthorizeUrl(
  config: GoogleConfig,
  options: { redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(authorizeUrl);
  url.search = new URLSearchParams({
    client_id: config.GOOGLE_OAUTH_CLIENT_ID,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope: requestedScopes(config).join(" "),
    // Keep scopes granted earlier, so adding Apps Script does not drop Gmail settings.
    include_granted_scopes: "true",
    // A refresh token is only returned with offline access, and reliably only with a fresh consent.
    access_type: "offline",
    prompt: "consent",
    state: options.state,
    code_challenge: options.codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function tokenRequest(fetcher: Fetch, body: Record<string, string>): Promise<GoogleTokens> {
  let response: Response;
  try {
    response = await fetcher(tokenUrl, {
      method: "POST",
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    // The name and message of a network error carry no request data.
    console.error(
      "Google token request failed",
      error instanceof Error ? error.name + ": " + error.message : "",
    );
    throw new Error("Google could not be reached.");
  }
  const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    // Never surface Google's response body: it may echo request details.
    if (result.error === "invalid_grant") throw new GoogleGrantError("Google access was revoked.");
    throw new Error("Google token request failed (HTTP " + response.status + ").");
  }
  const { access_token, expires_in, refresh_token, scope, token_type } = result;
  if (
    typeof access_token !== "string" ||
    !/^[\x21-\x7e]+$/.test(access_token) ||
    typeof token_type !== "string" ||
    token_type.toLowerCase() !== "bearer" ||
    typeof expires_in !== "number" ||
    !Number.isFinite(expires_in) ||
    expires_in <= 0
  ) {
    throw new Error("Google returned an unexpected token response.");
  }
  return {
    accessToken: access_token,
    expiresAt: Date.now() + Math.min(3600, expires_in) * 1000,
    refreshToken: typeof refresh_token === "string" ? refresh_token : undefined,
    scope: typeof scope === "string" ? scope.split(" ") : [],
  };
}

export function exchangeGoogleCode(
  fetcher: Fetch,
  config: GoogleConfig,
  options: { code: string; verifier: string; redirectUri: string },
): Promise<GoogleTokens> {
  return tokenRequest(fetcher, {
    grant_type: "authorization_code",
    code: options.code,
    code_verifier: options.verifier,
    redirect_uri: options.redirectUri,
    client_id: config.GOOGLE_OAUTH_CLIENT_ID,
    client_secret: config.GOOGLE_OAUTH_CLIENT_SECRET,
  });
}

export function refreshGoogleToken(
  fetcher: Fetch,
  config: GoogleConfig,
  refreshToken: string,
): Promise<GoogleTokens> {
  return tokenRequest(fetcher, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.GOOGLE_OAUTH_CLIENT_ID,
    client_secret: config.GOOGLE_OAUTH_CLIENT_SECRET,
  });
}

/** The verified email of the signed-in Google account. */
export async function googleEmail(fetcher: Fetch, accessToken: string): Promise<string> {
  const response = await fetcher(userinfoUrl, {
    headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Google did not return the signed-in account.");
  const { email, email_verified } = (await response.json()) as Record<string, unknown>;
  if (typeof email !== "string" || email_verified !== true)
    throw new Error("Google did not return a verified email address.");
  return email.toLowerCase();
}

/** Best effort: drop a Google grant we will not keep. */
export async function revokeGoogleToken(fetcher: Fetch, token: string): Promise<void> {
  try {
    await fetcher(revokeUrl, {
      method: "POST",
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // The grant is unusable to us either way.
  }
}
