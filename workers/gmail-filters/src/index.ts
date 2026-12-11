import { Validator } from "@cfworker/json-schema";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { createGmailClient, type Env, type Fetch } from "./gmail";
import { toolDefinitionMap } from "./tools";

export function createWorker(fetcher?: Fetch) {
  const gmail = createGmailClient(fetcher);
  return {
    fetch(request: Request, env: Env, context: { access?: unknown }) {
      if (!context.access) return new Response("Unauthorized", { status: 401 });
      if (new URL(request.url).pathname !== "/mcp")
        return new Response("Not found", { status: 404 });
      return createMcpHandler(() => {
        const server = new Server(
          { name: "gmail-filters", version: "0.1.0" },
          { capabilities: { tools: {} } },
        );
        server.setRequestHandler("tools/list", async () => ({
          tools: Array.from(
            toolDefinitionMap.values(),
            ({ name, description, inputSchema, annotations }) => ({
              name,
              description,
              inputSchema,
              annotations,
            }),
          ),
        }));
        server.setRequestHandler("tools/call", async ({ params }) => {
          try {
            const tool = toolDefinitionMap.get(params.name);
            if (!tool) throw new Error("Unknown Gmail filter tool.");
            const args = params.arguments ?? {};
            if (!new Validator(tool.inputSchema).validate(args).valid) {
              throw new Error("Invalid arguments for this Gmail filter tool.");
            }
            const id = typeof args.id === "string" ? args.id : undefined;
            let result;
            switch (params.name) {
              case "list_gmail_filters":
                result = await gmail(env, "GET");
                break;
              case "get_gmail_filter":
                result = await gmail(env, "GET", id);
                break;
              case "create_gmail_filter":
                result = await gmail(env, "POST", undefined, args.requestBody);
                break;
              case "delete_gmail_filter":
                result = await gmail(env, "DELETE", id);
                break;
              default:
                throw new Error("Unknown Gmail filter tool.");
            }
            return {
              structuredContent: result,
              content: [{ type: "text", text: JSON.stringify(result) }],
            };
          } catch (error) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: error instanceof Error ? error.message : "Gmail filter request failed.",
                },
              ],
            };
          }
        });
        return server;
      }).fetch(request);
    },
  };
}

export default createWorker();
