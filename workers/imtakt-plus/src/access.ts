import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export type AccessEnv = { ACCESS_ISSUER?: string; ACCESS_AUD?: string };
let remote: JWTVerifyGetKey | undefined;

/**
 * Whether Cloudflare Access let the request in. A Worker with static assets gets no `ctx.access`
 * (https://developers.cloudflare.com/workers/configuration/cloudflare-access/#ctxaccess-limitations),
 * so this verifies the token of Access itself.
 */
export async function accessGranted(request: Request, env: AccessEnv, keys?: JWTVerifyGetKey) {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  const { ACCESS_ISSUER: issuer, ACCESS_AUD: audience } = env;
  if (!issuer || !audience) {
    console.error("ACCESS_ISSUER or ACCESS_AUD is missing");
    return false;
  }
  keys ??= remote ??= createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  try {
    await jwtVerify(token, keys, { issuer, audience });
    return true;
  } catch (error) {
    console.error("Access token rejected:", String(error));
    return false;
  }
}
