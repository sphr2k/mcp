import { Validator } from "@cfworker/json-schema";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import type { createGmailClient } from "./gmail";
import { toolDefinitionMap } from "./tools";

type GmailClient = ReturnType<typeof createGmailClient>;

/** Stateless Streamable HTTP MCP endpoint, called only after OAuth validated the request. */
export function handleMcp(request: Request, gmail: GmailClient, token: string): Promise<Response> {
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
            result = await gmail(token, "GET");
            break;
          case "get_gmail_filter":
            result = await gmail(token, "GET", id);
            break;
          case "create_gmail_filter":
            result = await gmail(token, "POST", undefined, args.requestBody);
            break;
          case "delete_gmail_filter":
            result = await gmail(token, "DELETE", id);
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
}
