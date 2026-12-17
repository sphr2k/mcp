import { describe, expect, test } from "bun:test";
import { type Env } from "./src/index";
import { signStreamUrl, verifyStream } from "./src/stream-signing";

const env: Env = {
  YOUTUBE_STREAM_SECRET: "test-secret",
  YOUTUBE_MEDIA_BASE_URL: "https://media.example",
};
const VIDEO_ID = "dQw4w9WgXcQ";

describe("signed stream URLs", () => {
  test("round-trips through sign and verify", async () => {
    const { streamUrl } = await signStreamUrl(env, VIDEO_ID);
    const url = new URL(streamUrl);
    expect(url.pathname).toBe(`/stream/${VIDEO_ID}`);
    expect(
      await verifyStream(
        env,
        VIDEO_ID,
        url.searchParams.get("exp") ?? "",
        url.searchParams.get("sig") ?? "",
      ),
    ).toBe(true);
  });

  test("rejects tampered video, signature, and expired links", async () => {
    const { streamUrl } = await signStreamUrl(env, VIDEO_ID);
    const url = new URL(streamUrl);
    const exp = url.searchParams.get("exp") ?? "";
    const sig = url.searchParams.get("sig") ?? "";
    expect(await verifyStream(env, "aqz-KE-bpKQ", exp, sig)).toBe(false);
    expect(await verifyStream(env, VIDEO_ID, exp, `${sig}00`)).toBe(false);
    expect(await verifyStream(env, VIDEO_ID, "1", sig)).toBe(false);
    expect(await verifyStream({ ...env, YOUTUBE_STREAM_SECRET: "other" }, VIDEO_ID, exp, sig)).toBe(
      false,
    );
  });

  test("refuses to sign without a configured secret", async () => {
    await expect(signStreamUrl({}, VIDEO_ID)).rejects.toThrow("not configured");
    await expect(
      signStreamUrl(
        { YOUTUBE_ALLOW_UNSIGNED_STREAMS: "1", YOUTUBE_MEDIA_BASE_URL: "https://media.example" },
        VIDEO_ID,
      ),
    ).resolves.toBeDefined();
  });

  test("refuses to sign without a media origin", async () => {
    await expect(signStreamUrl({ YOUTUBE_STREAM_SECRET: "s" }, VIDEO_ID)).rejects.toThrow(
      "YOUTUBE_MEDIA_BASE_URL",
    );
  });
});
