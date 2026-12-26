import type { Env } from "./env";
import { newExpiry, signResourceUrl } from "./signing";

/** One KV entry. The signed addresses let the media Worker check the expiry on each read. */
interface Entry {
  stream: string;
  player?: string;
  jpeg?: string;
}

export const linksConfigured = (env: Env) =>
  Boolean(env.MEDIA_LINKS && env.YTDLP_MEDIA_BASE_URL && env.YTDLP_STREAM_SECRET);

const isoTime = (exp: number) => new Date(exp * 1000).toISOString();

async function put(env: Env, id: string, entry: Entry, exp: number) {
  await env.MEDIA_LINKS!.put(id, JSON.stringify(entry), { expiration: exp });
  const { origin } = new URL(entry.stream);
  return { streamUrl: `${origin}/s/${id}`, playerUrl: `${origin}/p/${id}` };
}

const newId = () => crypto.randomUUID().replaceAll("-", "");

/** Store a stream and its player page. `resource` names the media Worker route of the stream. */
export async function saveStream(env: Env, resource: string, stream: unknown, player: unknown) {
  const exp = newExpiry();
  const entry = {
    stream: await signResourceUrl(env, resource, stream, exp),
    player: await signResourceUrl(env, "play.html", player, exp),
  };
  return { ...(await put(env, newId(), entry, exp)), expiresAt: isoTime(exp) };
}

/** Store base64 JPEGs with one expiry and return their addresses in the same order. */
export async function saveImages(env: Env, jpegs: string[]) {
  const exp = newExpiry();
  const urls = await Promise.all(
    jpegs.map(async (jpeg) => {
      const id = newId();
      const stream = await signResourceUrl(env, "frame.jpg", { id }, exp);
      return (await put(env, id, { stream, jpeg }, exp)).streamUrl;
    }),
  );
  return { urls, expiresAt: isoTime(exp) };
}

/** `/s/<id>` is the stream or image, `/p/<id>` the player page. */
const SHORT_LINK = /^\/(s|p)\/([a-f0-9]{32})$/;
export const isShortLink = (pathname: string) => SHORT_LINK.test(pathname);

/** Return the signed address behind a short link, and the image if the entry holds one. */
export async function openLink(env: Env, pathname: string) {
  const [, kind, id] = SHORT_LINK.exec(pathname) ?? [];
  const raw = id && (await env.MEDIA_LINKS?.get(id));
  if (!raw) return undefined;
  const { stream, player, jpeg } = JSON.parse(raw) as Entry;
  const url = kind === "s" ? stream : player;
  return url ? { url, jpeg } : undefined;
}
