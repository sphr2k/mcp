import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "./env";
import { pickFrameSource } from "./formats";
import type { ResolveMediaFn } from "./server";
import { isSafeUpstreamUrl, newExpiry, signResourceUrl } from "./signing";

const MAX_FRAMES = 12;

export interface FramesRequest {
  url: string;
  headers: Record<string, string>;
  hls: boolean;
  maxHeight: number;
  timestamps?: number[];
  start?: number;
  end?: number;
  count?: number;
}

export interface FramesResult {
  durationSec: number;
  frames: { timestampSec: number; width: number; height: number; jpeg: string }[];
  /** Requested times whose part of the video the source did not deliver. */
  missingSec: number[];
}

export type ReadFramesFn = (request: FramesRequest) => Promise<FramesResult>;

const fail = (text: string) => ({
  isError: true as const,
  content: [{ type: "text" as const, text }],
});

/** Store one JPEG with its signed address, so that the media Worker checks the expiry on each read. */
async function imageLink(env: Env, jpeg: string, exp: number) {
  const id = crypto.randomUUID().replaceAll("-", "");
  const stream = await signResourceUrl(env, "frame.jpg", { id }, exp);
  await env.MEDIA_LINKS!.put(id, JSON.stringify({ stream, jpeg }), { expiration: exp });
  return new URL(stream).origin + "/s/" + id;
}

export function registerFrames(
  server: McpServer,
  env: Env,
  resolve: ResolveMediaFn,
  readFrames: ReadFramesFn,
) {
  server.registerTool(
    "media_get_frames",
    {
      description:
        "Look at a public video, also without captions: returns JPEG links of still frames in time order. Pass either timestamps, or count with an optional start and end to sample an interval evenly. Fetch each imageUrl to see the frame. Request the times in missingSec again if you need them.",
      inputSchema: z.object({
        url: z.string().trim().max(2000).refine(isSafeUpstreamUrl, "Use a public http(s) URL."),
        timestamps: z
          .array(z.number().min(0))
          .min(1)
          .max(MAX_FRAMES)
          .optional()
          .describe("Seconds from the start. Times that show the same frame return it once."),
        count: z
          .number()
          .int()
          .min(1)
          .max(MAX_FRAMES)
          .optional()
          .describe("Number of samples, by default 6. Not with timestamps."),
        start: z.number().min(0).optional().describe("Start of the interval in seconds."),
        end: z.number().positive().optional().describe("End of the interval in seconds."),
        max_height: z
          .number()
          .int()
          .min(144)
          .max(2160)
          .default(720)
          .describe(
            "Maximum image height in pixels (default 720). Use 1080 or 2160 for small text when available.",
          ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ url, timestamps, count, start, end, max_height }) => {
      if (!env.MEDIA_LINKS || !env.YTDLP_MEDIA_BASE_URL || !env.YTDLP_STREAM_SECRET)
        return fail("Media links are not configured on this server.");
      if (timestamps && (count ?? start ?? end) !== undefined)
        return fail("Use either timestamps or count, start and end.");
      if (start !== undefined && end !== undefined && start >= end)
        return fail("start must be before end.");
      try {
        const info = await resolve(url);
        const { durationSec, frames, missingSec } = await readFrames({
          ...pickFrameSource(info, max_height),
          maxHeight: max_height,
          ...(timestamps ? { timestamps } : { count: count ?? 6, start, end }),
        });
        const exp = newExpiry();
        const data = {
          id: info.id,
          title: info.title,
          extractor: info.extractor,
          durationSec,
          expiresAt: new Date(exp * 1000).toISOString(),
          frames: await Promise.all(
            frames.map(async ({ jpeg, ...frame }) => ({
              ...frame,
              imageUrl: await imageLink(env, jpeg, exp),
            })),
          ),
          ...(missingSec.length && { missingSec }),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(data) }],
          structuredContent: data,
        };
      } catch (error) {
        return fail(error instanceof Error ? error.message : "Could not read the video.");
      }
    },
  );
}
