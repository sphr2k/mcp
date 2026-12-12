import { afterEach, expect, spyOn, test } from "bun:test";
import { bringGet } from "../workers/bring/vendor/bring-mcp-catalog/src/bringHttp";

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

test("Bring requests use manual redirects and a timeout signal", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("{}", { status: 200 }),
  );
  await bringGet({ Authorization: "Bearer secret" }, "bringlists");
  const init = fetchMock.mock.calls[0]![1]!;
  expect(init.redirect).toBe("manual");
  expect(init.signal).toBeInstanceOf(AbortSignal);
});

test("a Bring redirect is an error without leaking body or location", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("secret-body", { status: 302, headers: { location: "https://evil.example/" } }),
  );
  const error = await bringGet({ Authorization: "Bearer secret" }, "bringlists").catch((e) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toContain("redirect 302");
  expect(error.message).not.toContain("evil.example");
  expect(error.message).not.toContain("secret");
});

test("a Bring upstream error omits the response body", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(new Response("secret-body", { status: 500 }));
  const error = await bringGet({}, "bringlists").catch((e) => e);
  expect(error.message).toContain("(500)");
  expect(error.message).not.toContain("secret-body");
});

test("a Bring timeout becomes a plain error", async () => {
  spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("timed out", "TimeoutError"));
  const error = await bringGet({}, "bringlists").catch((e) => e);
  expect(error.message).toContain("timed out");
});
