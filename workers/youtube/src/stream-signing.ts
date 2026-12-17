// Shared by the MCP Worker (signs) and the media Worker (verifies). A signature binds
// one video and one resource (audio, a DASH manifest or one itag) to an expiry time.
export interface StreamEnv {
  YOUTUBE_STREAM_SECRET?: string;
  /** Origin of the media Worker. Required: the MCP Worker refuses to serve without it. */
  YOUTUBE_MEDIA_BASE_URL?: string;
}

export const STREAM_TTL_SECONDS = 4 * 3600;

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

export function newExpiry(now = Date.now()): number {
  return Math.floor(now / 1000) + STREAM_TTL_SECONDS;
}

export async function signedMediaUrl(
  env: StreamEnv,
  videoId: string,
  resource: string,
  exp: number,
): Promise<string> {
  const secret = env.YOUTUBE_STREAM_SECRET;
  if (!secret) throw new Error("YOUTUBE_STREAM_SECRET is not configured.");
  const origin = env.YOUTUBE_MEDIA_BASE_URL;
  if (!origin) throw new Error("YOUTUBE_MEDIA_BASE_URL is not configured.");
  const sig = await hmacHex(secret, `${videoId}.${resource}.${exp}`);
  return `${origin.replace(/\/$/, "")}/m/${videoId}/${resource}?exp=${exp}&sig=${sig}`;
}

export async function verifyMedia(
  env: StreamEnv,
  videoId: string,
  resource: string,
  exp: string,
  sig: string,
): Promise<boolean> {
  const secret = env.YOUTUBE_STREAM_SECRET;
  if (!secret) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacHex(secret, `${videoId}.${resource}.${expNum}`);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
