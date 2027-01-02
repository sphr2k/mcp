import { expect, test } from "bun:test";
import { createCatalog } from "../workers/skills/src/catalog";
import { createSkillsWorker } from "../workers/skills/src/server";

const files = {
  "../skills/route/SKILL.md":
    "---\nname: route\ndescription: Plan a multi-leg trip.\n---\n# Route workflow",
  "../skills/route/references/details/routing.md": "# Routing detail",
  "../skills/other/SKILL.md":
    "---\nname: other\ndescription: Check availability.\n---\n# Availability",
  "../skills/other/references/private.md": "# Other skill reference",
};

test("validates the committed Skill Markdown catalog", async () => {
  const source = new URL("../workers/skills/", import.meta.url);
  const glob = new Bun.Glob("skills/*/**/*.md");
  const docs: Record<string, string> = {};
  for await (const path of glob.scan({ cwd: source.pathname })) {
    docs["../" + path] = await Bun.file(new URL(path, source)).text();
  }
  expect(() => createCatalog(docs)).not.toThrow();
  const catalog = createCatalog(docs);
  for (const name of ["interface-design", "impeccable", "web-design-guidelines"]) {
    const skill = catalog.get(name);
    expect(skill?.references.length).toBeGreaterThan(0);
    for (const ref of skill!.references) expect(catalog.get(name, ref)?.markdown).toBeTruthy();
  }
  expect(catalog.get("impeccable", "references/shape.md")?.markdown).toContain("# Shape");
  expect(catalog.get("web-design-guidelines", "references/command.md")?.markdown).toContain(
    "Accessibility",
  );
  expect(() =>
    createCatalog({ "../skills/wrong/SKILL.md": files["../skills/route/SKILL.md"] }),
  ).toThrow("differs from directory");
});

test("Skills MCP lists and reads bundled Markdown behind Access", async () => {
  const worker = createSkillsWorker(files);
  function call(method: string, params: object, access = true) {
    return worker.fetch(
      new Request("https://mcp-skills.example/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      {},
      (access ? { access: {} } : {}) as never,
    );
  }
  expect((await call("tools/list", {}, false)).status).toBe(401);
  const listed = await call("tools/call", { name: "list_skills", arguments: { query: "TRIP" } });
  const result = await listed.text();
  expect(result).toContain("Plan a multi-leg trip.");
  expect(result).not.toContain("Check availability.");
  expect(result).not.toContain("# Route workflow");
  const skill = await call("tools/call", { name: "get_skill", arguments: { name: "route" } });
  const body = await skill.text();
  expect(body).toContain("# Route workflow");
  expect(body).toContain("references/details/routing.md");
  for (const [reference, expected] of [
    ["references/details/routing.md", "# Routing detail"],
    ["../other/references/private.md", "Skill or reference not found."],
    ["references/private.md", "Skill or reference not found."],
  ]) {
    const response = await call("tools/call", {
      name: "get_skill",
      arguments: { name: "route", reference },
    });
    expect(await response.text()).toContain(expected);
  }
});
