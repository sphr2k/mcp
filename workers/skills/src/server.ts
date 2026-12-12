import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createCatalog, skillName } from "./catalog";

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

export function createSkillsWorker(files: Readonly<Record<string, string>>) {
  const catalog = createCatalog(files);
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "skills", title: "Skills", version: "0.1.0" });
    server.registerTool(
      "list_skills",
      {
        description:
          "Discover repository-managed Companion skills by name or purpose. Use get_skill to read a matching workflow before applying it.",
        inputSchema: z.object({ query: z.string().max(200).default("") }),
        annotations,
      },
      ({ query }) => {
        const data = { skills: catalog.list(query) };
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      },
    );
    server.registerTool(
      "get_skill",
      {
        description:
          "Read a Companion skill by exact name, or a Markdown reference listed by an earlier call to this tool. Omit reference to load SKILL.md.",
        inputSchema: z.object({
          name: skillName,
          reference: z.string().min(1).max(300).optional(),
        }),
        annotations,
      },
      ({ name, reference }) => {
        const data = catalog.get(name, reference);
        if (!data)
          return {
            isError: true,
            content: [{ type: "text", text: "Skill or reference not found." }],
          };
        const references = data.references.length
          ? `\n\nAvailable references: ${data.references.join(", ")}`
          : "";
        return {
          content: [{ type: "text", text: data.markdown + references }],
          structuredContent: data,
        };
      },
    );
    return server;
  });

  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const reply = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), { status, headers });

  return {
    async fetch(request: Request, env: object, ctx: Parameters<typeof handler>[2]) {
      if (new URL(request.url).pathname !== "/mcp") return reply(404, "not_found");
      if (!ctx.access) return reply(401, "unauthorized");
      return handler(request, env, ctx);
    },
  };
}
