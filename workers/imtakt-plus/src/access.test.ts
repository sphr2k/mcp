import { expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { accessGranted } from "./access";

const env = { ACCESS_ISSUER: "https://team.test", ACCESS_AUD: "ingress" };
const ours = await generateKeyPair("RS256");
const foreign = await generateKeyPair("RS256");
const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(ours.publicKey)), alg: "RS256" }] });
const request = async ({
  key = ours.privateKey,
  iss = env.ACCESS_ISSUER,
  aud = "ingress",
  exp = "1m",
}) =>
  new Request("https://worker.test/mcp", {
    headers: {
      "cf-access-jwt-assertion": await new SignJWT({})
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer(iss)
        .setAudience([aud])
        .setExpirationTime(exp)
        .sign(key),
    },
  });

test("only a valid token of this Access application is accepted", async () => {
  expect(await accessGranted(await request({}), env, keys)).toBe(true);
  for (const wrong of [
    { key: foreign.privateKey },
    { iss: "https://other.test" },
    { aud: "other" },
    { exp: "-1m" },
  ])
    expect(await accessGranted(await request(wrong), env, keys)).toBe(false);
  expect(await accessGranted(new Request("https://worker.test/mcp"), env, keys)).toBe(false);
});
test("without its configuration the Worker accepts no token", async () => {
  expect(await accessGranted(await request({}), {}, keys)).toBe(false);
  expect(await accessGranted(await request({}), { ...env, ACCESS_AUD: "" }, keys)).toBe(false);
});
