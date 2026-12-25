import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SplitwiseClient, SplitwiseError, scanLimit } from "./splitwise";

type Env = { SPLITWISE_SESSION_COOKIE?: string };

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const id = z.number().int().positive();
const date = z.iso.date();

async function answer(load: () => Promise<Record<string, unknown>>) {
  try {
    const data = await load();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data) }],
      structuredContent: data,
    };
  } catch (error) {
    const { kind, message } =
      error instanceof SplitwiseError
        ? error
        : { kind: "upstream", message: "The Splitwise request failed." };
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ error: kind, message }) }],
      isError: true as const,
    };
  }
}

function createServer(client: SplitwiseClient) {
  const server = new McpServer(
    { name: "splitwise", title: "Splitwise", version: "0.1.0" },
    {
      instructions:
        "Read-only access to the user's Splitwise account. Amounts are decimal strings in the given currency; never add up different currencies. A positive balance means the user is owed money. Find IDs with list_groups and list_friends.",
    },
  );
  server.registerTool(
    "get_current_user",
    { description: "Get the Splitwise user this server reads.", annotations },
    () => answer(async () => ({ user: await client.currentUser() })),
  );
  server.registerTool(
    "list_groups",
    {
      description:
        "List the user's Splitwise groups with their members. Group 0 holds expenses outside of any group. Use get_group for balances and debts.",
      annotations,
    },
    () =>
      answer(async () => ({
        groups: (await client.groups()).map(({ id, name, group_type, updated_at, members }) => ({
          id,
          name,
          group_type,
          updated_at,
          members: members.map(({ id, first_name, last_name }) => ({ id, first_name, last_name })),
        })),
      })),
  );
  server.registerTool(
    "get_group",
    {
      description: "Get one group with member balances and who owes whom.",
      inputSchema: z.object({ group_id: id.or(z.literal(0)) }),
      annotations,
    },
    ({ group_id }) => answer(async () => ({ group: await client.group(group_id) })),
  );
  server.registerTool(
    "list_friends",
    {
      description: "List the user's Splitwise friends with balances, in total and per group.",
      annotations,
    },
    () => answer(async () => ({ friends: await client.friends() })),
  );
  server.registerTool(
    "list_expenses",
    {
      description: `List or search expenses and payments, without deleted ones. query matches description, notes and category, ignoring case and accents. One call reads up to ${scanLimit} expenses. When next_offset is not null, more may follow, even if expenses is empty: repeat the call with that offset.`,
      inputSchema: z.object({
        group_id: id.optional(),
        dated_after: date.optional().describe("First day to include, YYYY-MM-DD (UTC)."),
        dated_before: date.optional().describe("Last day to include, YYYY-MM-DD (UTC)."),
        query: z.string().trim().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0).describe("next_offset of the previous call."),
      }),
      annotations,
    },
    (search) => answer(() => client.expenses(search)),
  );
  server.registerTool(
    "get_expense",
    {
      description: "Get one expense by ID, with each person's paid and owed share.",
      inputSchema: z.object({ expense_id: id }),
      annotations,
    },
    ({ expense_id }) => answer(async () => ({ expense: await client.expense(expense_id) })),
  );
  return server;
}

const reply = (status: number, error: string) =>
  Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
  );

export default {
  async fetch(request: Request, env: Env, ctx: Parameters<ReturnType<typeof createMcpHandler>>[2]) {
    if (new URL(request.url).pathname !== "/mcp") return reply(404, "not_found");
    if (!ctx.access) return reply(401, "unauthorized");
    const session = env.SPLITWISE_SESSION_COOKIE;
    // Cookie octets only, so the value cannot add another cookie or header.
    if (!session || !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(session))
      return reply(503, "credential_configuration_unavailable");
    const client = new SplitwiseClient(session);
    return createMcpHandler(() => createServer(client))(request, env, ctx);
  },
};
