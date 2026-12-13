import { expect, spyOn, test } from "bun:test";
import gateway from "./src/gateway";

const env = {
  API_BASE_URL: "https://backend.example.test",
  GMAILDESIREDRULES_TOKEN: "service-token",
};

const request = (method: string, params?: unknown) =>
  new Request("https://mcp.example.test/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: "Bearer client-token",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

async function result(response: Response) {
  expect(response.status).toBe(200);
  const text = await response.text();
  return JSON.parse(
    text.startsWith("{")
      ? text
      : text
          .split("\n")
          .find((line) => line.startsWith("data: "))!
          .slice(6),
  );
}

test("generated tools use Access and forward the approved preview to the configured backend", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ publication: "verified" }),
  );
  try {
    expect((await gateway.fetch(request("tools/list"), env, {})).status).toBe(401);
    const ctx = { access: {} };
    const listed = await result(await gateway.fetch(request("tools/list"), env, ctx));
    expect(listed.result.tools.map(({ name }: { name: string }) => name).sort()).toEqual([
      "get_gmail_desired_rule",
      "list_gmail_desired_rules",
      "preview_gmail_desired_rules",
      "publish_gmail_desired_rules",
    ]);
    const publish = listed.result.tools.find(
      ({ name }: { name: string }) => name === "publish_gmail_desired_rules",
    );
    expect(publish.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    const body = { preview_id: "ac2fbb3c-a785-4c33-9feb-aa01bbf347ed" };
    const called = await result(
      await gateway.fetch(
        request("tools/call", {
          name: publish.name,
          arguments: { requestBody: body },
        }),
        env,
        ctx,
      ),
    );
    expect(called.result.isError).not.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(env.API_BASE_URL + "/publish");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer service-token");
    expect(init).toMatchObject({ method: "POST", redirect: "error", body: JSON.stringify(body) });
  } finally {
    fetchMock.mockRestore();
  }
});
