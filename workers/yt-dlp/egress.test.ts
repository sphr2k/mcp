import { describe, expect, test } from "bun:test";
import { egressFetch, type EgressEnv } from "./src/youtube/egress";

const on: EgressEnv = {
  YOUTUBE_EGRESS_ENABLED: "1",
  YOUTUBE_EGRESS_HTTP_BASE: "https://egress-http.example",
  YOUTUBE_EGRESS_TOKEN: "t".repeat(32),
};

type Call = { url: string; headers: Headers; method: string };

function recorder(responses: Array<Response | (() => Response)>) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      method: init?.method ?? "GET",
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
  return { fn, calls };
}

describe("egressFetch", () => {
  test("is plain upstream when disabled", async () => {
    const { fn, calls } = recorder([new Response("ok")]);
    const f = egressFetch({}, fn);
    await f("https://www.youtube.com/watch?v=x");
    expect(calls[0].url).toBe("https://www.youtube.com/watch?v=x");
    expect(calls[0].headers.get("x-egress-host")).toBeNull();
  });

  test("routes a youtube request through the egress endpoint with host and token", async () => {
    const { fn, calls } = recorder([new Response("ok", { status: 200 })]);
    const f = egressFetch(on, fn);
    const res = await f("https://www.youtube.com/youtubei/v1/player?key=k", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(calls[0].url).toBe("https://egress-http.example/youtubei/v1/player?key=k");
    expect(calls[0].headers.get("x-egress-host")).toBe("www.youtube.com");
    expect(calls[0].headers.get("authorization")).toBe(`Bearer ${"t".repeat(32)}`);
    expect(calls[0].method).toBe("POST");
  });

  test("keeps Range so media streams can resume", async () => {
    const { fn, calls } = recorder([new Response("x", { status: 206 })]);
    await egressFetch(on, fn)("https://rr3---sn-abc.googlevideo.com/videoplayback?itag=140", {
      headers: { Range: "bytes=0-99" },
    });
    expect(calls[0].headers.get("range")).toBe("bytes=0-99");
    expect(calls[0].headers.get("x-egress-host")).toBe("rr3---sn-abc.googlevideo.com");
  });

  test("follows a redirect and updates X-Egress-Host to the new host", async () => {
    const redirect = new Response(null, {
      status: 302,
      headers: { location: "https://rr3---sn-other.googlevideo.com/videoplayback?itag=140" },
    });
    const { fn, calls } = recorder([redirect, new Response("data", { status: 206 })]);
    const res = await egressFetch(
      on,
      fn,
    )("https://rr3---sn-abc.googlevideo.com/videoplayback?itag=140");
    expect(res.status).toBe(206);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.get("x-egress-host")).toBe("rr3---sn-other.googlevideo.com");
    expect(calls[1].url).toBe("https://egress-http.example/videoplayback?itag=140");
  });

  test("refuses a host outside the allowlist without calling upstream", async () => {
    const { fn, calls } = recorder([]);
    await expect(egressFetch(on, fn)("https://example.com/")).rejects.toThrow("host not allowed");
    expect(calls).toHaveLength(0);
  });

  test("refuses a redirect to a host outside the allowlist", async () => {
    const redirect = new Response(null, {
      status: 302,
      headers: { location: "https://example.com/" },
    });
    const { fn, calls } = recorder([redirect]);
    await expect(egressFetch(on, fn)("https://www.youtube.com/x")).rejects.toThrow(
      "host not allowed",
    );
    expect(calls).toHaveLength(1);
  });

  test("fails closed when enabled without endpoint or token", () => {
    expect(() => egressFetch({ YOUTUBE_EGRESS_ENABLED: "1" })).toThrow("missing");
  });
});

describe("egressFetch fallback mode", () => {
  const fb: EgressEnv = { ...on, YOUTUBE_EGRESS_MODE: "fallback" };

  test("uses the direct answer when YouTube does not block", async () => {
    const { fn, calls } = recorder([new Response("ok", { status: 200 })]);
    await egressFetch(fb, fn)("https://www.youtube.com/watch?v=x");
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get("x-egress-host")).toBeNull();
  });

  test("retries through the egress on 403", async () => {
    const { fn, calls } = recorder([
      new Response("no", { status: 403 }),
      new Response("ok", { status: 200 }),
    ]);
    const res = await egressFetch(fb, fn)("https://rr3---sn-a.googlevideo.com/videoplayback");
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.get("x-egress-host")).toBe("rr3---sn-a.googlevideo.com");
  });

  test("retries through the egress when the player says LOGIN_REQUIRED", async () => {
    const blocked = () =>
      new Response(JSON.stringify({ playabilityStatus: { status: "LOGIN_REQUIRED" } }), {
        status: 200,
      });
    const { fn, calls } = recorder([blocked, new Response("{}", { status: 200 })]);
    await egressFetch(fb, fn)("https://www.youtube.com/youtubei/v1/player", {
      method: "POST",
      body: "{}",
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.get("x-egress-host")).toBe("www.youtube.com");
  });

  test("keeps the direct player answer when it is playable", async () => {
    const ok = () =>
      new Response(JSON.stringify({ playabilityStatus: { status: "OK" } }), { status: 200 });
    const { fn, calls } = recorder([ok]);
    const res = await egressFetch(fb, fn)("https://www.youtube.com/youtubei/v1/player", {
      method: "POST",
      body: "{}",
    });
    expect(calls).toHaveLength(1);
    expect(
      ((await res.json()) as { playabilityStatus: { status: string } }).playabilityStatus.status,
    ).toBe("OK");
  });
});

describe("egress default mode", () => {
  test("defaults to fallback when endpoint and token are configured", async () => {
    const { fn, calls } = recorder([new Response("ok", { status: 200 })]);
    await egressFetch(
      {
        YOUTUBE_EGRESS_HTTP_BASE: "https://egress-http.example",
        YOUTUBE_EGRESS_TOKEN: "t".repeat(32),
      },
      fn,
    )("https://www.youtube.com/x");
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get("x-egress-host")).toBeNull();
  });

  test("stays off without endpoint and token", async () => {
    const { fn, calls } = recorder([new Response("ok", { status: 200 })]);
    await egressFetch({}, fn)("https://www.youtube.com/x");
    expect(calls[0].url).toBe("https://www.youtube.com/x");
  });
});
