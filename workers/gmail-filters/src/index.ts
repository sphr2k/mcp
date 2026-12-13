import {
  AuthorizationError,
  CimdFetchError,
  GrantType,
  OAuthError,
  OAuthProvider,
  authorizationErrorRedirect,
  type ConsentDescription,
  type OAuthHelpers,
  type TokenExchangeCallbackOptions,
} from "@cloudflare/workers-oauth-provider";
import { serveGenerated } from "./generated/adapter";
import { desiredRulesFetch, type DesiredRulesConfig } from "./desired-rules/dispatch";
import { withoutRedirects, type Fetch } from "./gmail";
import {
  GoogleGrantError,
  exchangeGoogleCode,
  gmailScope,
  googleAuthorizeUrl,
  googleEmail,
  refreshGoogleToken,
  revokeGoogleToken,
  s256,
} from "./google";

export interface Env extends DesiredRulesConfig {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  GOOGLE_OAUTH_CLIENT_ID: string;
  GOOGLE_OAUTH_CLIENT_SECRET: string;
}

/** Stored encrypted in the grant; never part of an access token. */
interface GrantProps {
  email: string;
  googleRefreshToken: string;
  /** Present only between the Google callback and the first code exchange. */
  googleAccessToken?: string;
  googleExpiresAt?: number;
}

/** What the MCP endpoint receives with each access token. */
interface TokenProps {
  email: string;
  googleAccessToken: string;
}

const scope = "gmail.filters";
const html = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  for (const [key, value] of Object.entries(html)) headers.set(key, value);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title><h1>${escape(title)}</h1>${body}`,
    { status, headers },
  );
}

function consentPage(details: ConsentDescription, handle: string): string {
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  return `<p><strong>${escape(details.clientName)}</strong> wants to manage your Gmail filters and Apps Script projects.</p>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
<p>Next, Google asks you to sign in and allow access to Gmail settings.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <button name="decision" value="approve">Continue with Google</button>
  <button name="decision" value="deny">Deny</button>
</form>`;
}

/** Google's access token lives at most an hour; keep ours shorter so a refresh renews it first. */
function ttlFor(expiresAt: number): number {
  return Math.max(60, Math.floor((expiresAt - Date.now()) / 1000) - 120);
}

export function createWorker(unsafeFetch: Fetch = (url, init) => fetch(url, init)) {
  const fetcher = withoutRedirects(unsafeFetch);

  async function authorize(request: Request, env: Env): Promise<Response> {
    const oauth = env.OAUTH_PROVIDER;
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return page(
        "Connect Gmail Filters",
        consentPage(details, consent.handle),
        200,
        consent.headers,
      );
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const form = await request.formData();
    const handle = String(form.get("handle"));
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(request, handle);
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const { state, headers } = await oauth.beginUpstream(approved.request, {
      data: { verifier },
      headers: approved.headers,
    });
    headers.set(
      "Location",
      googleAuthorizeUrl(env, {
        redirectUri: new URL("/callback", request.url).toString(),
        state,
        codeChallenge: await s256(verifier),
        includeLabels: Boolean(
          env.GMAIL_RULES_OWNER && env.GMAIL_RULES_SCRIPT_ID && env.GMAIL_RULES_PREVIEW_KEY,
        ),
        includeMail: env.GMAIL_RULES_MAIL_TOOLS === "true",
        includeLogging: Boolean(env.GMAIL_RULES_LOG_PROJECT),
      }),
    );
    return new Response(null, { status: 302, headers });
  }

  async function callback(request: Request, env: Env): Promise<Response> {
    const oauth = env.OAUTH_PROVIDER;
    const {
      request: original,
      data,
      headers,
    } = await oauth.finishUpstream<{ verifier: string }>(request);
    const params = new URL(request.url).searchParams;
    const code = params.get("code");
    if (params.get("error") || !code) {
      headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
      return new Response(null, { status: 302, headers });
    }
    const google = await exchangeGoogleCode(fetcher, env, {
      code,
      verifier: data.verifier,
      redirectUri: new URL("/callback", request.url).toString(),
    });
    const email = await googleEmail(fetcher, google.accessToken).catch(async (error) => {
      await revokeGoogleToken(fetcher, google.refreshToken ?? google.accessToken);
      throw error;
    });
    const refuse = async (message: string) => {
      await revokeGoogleToken(fetcher, google.refreshToken ?? google.accessToken);
      return page("Access refused", `<p>${escape(message)}</p>`, 403, headers);
    };
    if (!google.scope.includes(gmailScope))
      return refuse("Allow access to your Gmail filters to use this connector.");
    if (!google.refreshToken)
      return refuse("Google returned no refresh token. Remove the app's access and try again.");
    const props: GrantProps = {
      email,
      googleRefreshToken: google.refreshToken,
      googleAccessToken: google.accessToken,
      googleExpiresAt: google.expiresAt,
    };
    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: email,
      metadata: {},
      scope: original.scope,
      props,
    });
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  }

  async function tokenExchangeCallback({
    grantType,
    props,
    env,
  }: TokenExchangeCallbackOptions<Env>) {
    const grant = props as GrantProps;
    if (
      grantType === GrantType.AUTHORIZATION_CODE &&
      grant.googleAccessToken &&
      grant.googleExpiresAt
    ) {
      const accessTokenProps: TokenProps = {
        email: grant.email,
        googleAccessToken: grant.googleAccessToken,
      };
      return {
        accessTokenProps,
        newProps: { email: grant.email, googleRefreshToken: grant.googleRefreshToken },
        accessTokenTTL: ttlFor(grant.googleExpiresAt),
      };
    }
    if (grantType !== GrantType.REFRESH_TOKEN) return;
    let google;
    try {
      google = await refreshGoogleToken(fetcher, env, grant.googleRefreshToken);
    } catch (error) {
      if (error instanceof GoogleGrantError)
        throw new OAuthError("invalid_grant", { description: "Google access was revoked" });
      throw new OAuthError("temporarily_unavailable", {
        description: "Google is unavailable",
        statusCode: 503,
      });
    }
    const accessTokenProps: TokenProps = {
      email: grant.email,
      googleAccessToken: google.accessToken,
    };
    const newProps: GrantProps = {
      email: grant.email,
      googleRefreshToken: google.refreshToken ?? grant.googleRefreshToken,
    };
    return { accessTokenProps, newProps, accessTokenTTL: ttlFor(google.expiresAt) };
  }

  const defaultHandler = {
    async fetch(request: Request, env: Env): Promise<Response> {
      const { pathname } = new URL(request.url);
      try {
        if (pathname === "/authorize") return await authorize(request, env);
        if (pathname === "/callback" && request.method === "GET")
          return await callback(request, env);
      } catch (error) {
        if (error instanceof AuthorizationError && error.redirectTo)
          return Response.redirect(error.redirectTo, 302);
        if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
          const message =
            error instanceof AuthorizationError
              ? error.description
              : "This app could not be verified.";
          return page("Authorization failed", `<p>${escape(message ?? "Start again.")}</p>`, 400);
        }
        if (error instanceof Error && !(error instanceof TypeError))
          return page("Authorization failed", `<p>${escape(error.message)}</p>`, 502);
        throw error;
      }
      return new Response("Not found", { status: 404 });
    },
  };

  const apiHandler = {
    async fetch(request: Request, env: Env, ctx: ExecutionContext) {
      const { email, googleAccessToken } = ctx.props as TokenProps;
      // OAuth already verified the caller; the generated server gets a fresh
      // per-request bearer instead of the client's token.
      return serveGenerated(
        request,
        {},
        {
          GOOGLE_TOKEN: googleAccessToken,
          GMAIL_RULES_OWNER: env.GMAIL_RULES_OWNER,
          GMAIL_RULES_SCRIPT_ID: env.GMAIL_RULES_SCRIPT_ID,
          GMAIL_RULES_PREVIEW_KEY: env.GMAIL_RULES_PREVIEW_KEY,
          GMAIL_RULES_MAIL_TOOLS: env.GMAIL_RULES_MAIL_TOOLS,
          GMAIL_RULES_LOG_PROJECT: env.GMAIL_RULES_LOG_PROJECT,
          DESIRED_RULES_EMAIL: email,
          [desiredRulesFetch]: fetcher,
        },
      );
    },
  };

  // The resource is this Worker's own origin, so one build serves workers.dev and a custom domain.
  const providers = new Map<string, OAuthProvider<Env>>();
  function provider(origin: string): OAuthProvider<Env> {
    let instance = providers.get(origin);
    if (!instance) {
      instance = new OAuthProvider<Env>({
        apiRoute: "/mcp",
        apiHandler,
        defaultHandler,
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/oauth/token",
        clientRegistrationEndpoint: "/register",
        clientIdMetadataDocumentEnabled: true,
        scopesSupported: [scope, "offline_access"],
        requiredScopes: [scope],
        resourceMetadata: { resource: origin + "/mcp", authorization_servers: [origin] },
        tokenExchangeCallback,
      });
      providers.set(origin, instance);
    }
    return instance;
  }

  return {
    fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      return provider(new URL(request.url).origin).fetch(request, env, ctx);
    },
  };
}

export default createWorker();
