export interface StreamEnv {
  YTDLP_STREAM_SECRET?: string;
  YTDLP_MEDIA_BASE_URL?: string;
}

export const STREAM_TTL_SECONDS = 4 * 3600;

export function newExpiry(now = Date.now()): number {
  return Math.floor(now / 1000) + STREAM_TTL_SECONDS;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded =
    encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signResourceUrl(
  env: StreamEnv,
  resource: string,
  payload: unknown,
  exp: number,
): Promise<string> {
  const secret = env.YTDLP_STREAM_SECRET;
  if (!secret) throw new Error("YTDLP_STREAM_SECRET is not configured.");
  const origin = env.YTDLP_MEDIA_BASE_URL;
  if (!origin) throw new Error("YTDLP_MEDIA_BASE_URL is not configured.");
  const encoded = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacHex(secret, `${resource}.${encoded}.${exp}`);
  return `${origin.replace(/\/$/, "")}/m/${resource}?t=${encoded}&exp=${exp}&sig=${sig}`;
}

export async function verifyResourceToken<T>(
  secret: string | undefined,
  resource: string,
  encoded: string | null,
  exp: string | null,
  sig: string | null,
  now = Date.now(),
): Promise<T | undefined> {
  if (!secret || !encoded || !exp || !sig) return undefined;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < Math.floor(now / 1000)) return undefined;
  const expected = await hmacHex(secret, `${resource}.${encoded}.${expNum}`);
  if (expected.length !== sig.length) return undefined;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(fromBase64Url(encoded))) as T;
  } catch {
    return undefined;
  }
}

export function isSafeUpstreamUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  // Reject IPv4 private / loopback / link-local / CGNAT / unspecified
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return false;
    }
  }
  // Reject IPv6 loopback, link-local, unique-local
  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "::1" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:")
    ) {
      return false;
    }
  }
  return true;
}
