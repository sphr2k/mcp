import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bring from "../workers/bring/src/index";
import offers from "../workers/offers/src/index";
import dhl from "../workers/dhl/src/gateway";
import { createSkillsWorker } from "../workers/skills/src/server";
import nextbike from "../workers/nextbike/src/index";
import { ADAPTER_SOURCE } from "../scripts/openapi-adapter.ts";

describe("shared generated-server adapter", () => {
  test("every OpenAPI Worker carries the identical adapter", () => {
    for (const worker of ["dhl", "gmail-filters", "pocket-casts"])
      expect(readFileSync(`workers/${worker}/src/generated/adapter.ts`, "utf8")).toBe(
        ADAPTER_SOURCE,
      );
  });

  test("hands the generated server a fresh bearer per request, playground off, no-store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-"));
    try {
      writeFileSync(join(dir, "adapter.ts"), ADAPTER_SOURCE);
      writeFileSync(
        join(dir, "index.ts"),
        `export default { fetch(request: Request, env: Record<string, unknown>) {
          return Response.json({ authorization: request.headers.get("authorization"), env });
        } };\n`,
      );
      const { serveGenerated } = await import(join(dir, "adapter.ts"));
      const seen: Array<{ authorization: string; env: Record<string, unknown> }> = [];
      for (let i = 0; i < 2; i++) {
        const response: Response = await serveGenerated(
          new Request("https://example.com/mcp", { headers: { authorization: "Bearer caller" } }),
          { KEEP: "env", MCP_AUTH_TOKENS: "persistent" },
          { EXTRA: "extra" },
        );
        expect(response.headers.get("cache-control")).toBe("no-store");
        seen.push(await response.json());
      }
      const [first, second] = seen;
      expect(first.authorization).not.toBe("Bearer caller");
      expect(first.authorization).toBe("Bearer " + first.env.MCP_AUTH_TOKEN);
      expect(first.env.MCP_AUTH_TOKEN).not.toBe(second.env.MCP_AUTH_TOKEN);
      expect(first.env).toMatchObject({ KEEP: "env", EXTRA: "extra", MCP_PLAYGROUND: "off" });
      expect(first.env.MCP_AUTH_TOKENS).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("uniform Access responses", () => {
  const skills = createSkillsWorker({
    "../skills/route/SKILL.md": "---\nname: route\ndescription: Plan.\n---\n# Route",
  });
  const workers: Record<string, (url: string, access: boolean) => Promise<Response>> = {
    nextbike: async (url, access) =>
      nextbike.fetch(new Request(url), {}, (access ? { access: {} } : {}) as never),
    skills: async (url, access) =>
      skills.fetch(new Request(url), {}, (access ? { access: {} } : {}) as never),
    bring: async (url, access) =>
      bring.fetch(
        new Request(url),
        { BRING_CREDENTIALS: "{}" },
        (access ? { access: {} } : {}) as never,
      ),
    offers: async (url, access) =>
      offers.fetch(
        new Request(url),
        { UPSTREAM: {} as never, CACHE: {} as never },
        (access ? { access: {} } : {}) as never,
      ),
    dhl: async (url, access) =>
      dhl.fetch(new Request(url), {}, (access ? { access: {} } : {}) as never),
  };
  for (const [name, call] of Object.entries(workers)) {
    for (const [label, url, access, status, error] of [
      ["missing Access", "https://w.example/mcp", false, 401, "unauthorized"],
      ["unknown path", "https://w.example/other", true, 404, "not_found"],
    ] as const) {
      test(`${name}: ${label}`, async () => {
        const response = await call(url, access);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error });
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      });
    }
  }
});
