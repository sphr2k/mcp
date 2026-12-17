// Shared by the MCP Worker (signs) and the media Worker (verifies).
export interface StreamEnv {
  YOUTUBE_STREAM_SECRET?: string;
  YOUTUBE_ALLOW_UNSIGNED_STREAMS?: string;
  /** Origin of the media Worker. Required: the MCP Worker refuses to serve without it. */
  YOUTUBE_MEDIA_BASE_URL?: string;
}

export const STREAM_TTL_SECONDS = 3600;

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function streamSecret(env: StreamEnv): string | undefined {
  if (env.YOUTUBE_STREAM_SECRET) return env.YOUTUBE_STREAM_SECRET;
  return env.YOUTUBE_ALLOW_UNSIGNED_STREAMS === "1" ? "unsigned-dev-secret" : undefined;
}

export async function signStreamUrl(
  env: StreamEnv,
  videoId: string,
): Promise<{ streamUrl: string; expiresAt: string }> {
  const secret = streamSecret(env);
  if (secret === undefined) throw new Error("YOUTUBE_STREAM_SECRET is not configured.");
  const exp = Math.floor(Date.now() / 1000) + STREAM_TTL_SECONDS;
  const sig = await hmacHex(secret, `${videoId}.${exp}`);
  const origin = env.YOUTUBE_MEDIA_BASE_URL;
  if (!origin) throw new Error("YOUTUBE_MEDIA_BASE_URL is not configured.");
  const streamUrl = `${origin.replace(/\/$/, "")}/stream/${videoId}?exp=${exp}&sig=${sig}`;
  return { streamUrl, expiresAt: new Date(exp * 1000).toISOString() };
}

export async function verifyStream(
  env: StreamEnv,
  videoId: string,
  exp: string,
  sig: string,
): Promise<boolean> {
  const secret = streamSecret(env);
  if (secret === undefined) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacHex(secret, `${videoId}.${expNum}`);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
