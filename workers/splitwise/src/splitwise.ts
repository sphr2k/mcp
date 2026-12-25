import { z } from "zod";

const origin = "https://secure.splitwise.com";
const timeoutMs = 15_000;

export type ErrorKind = "authentication" | "not_found" | "upstream" | "validation";

/** Messages are fixed texts: they never carry response bodies, headers or secrets. */
export class SplitwiseError extends Error {
  constructor(
    readonly kind: ErrorKind,
    message: string,
  ) {
    super(message);
  }
}

const expired = () =>
  new SplitwiseError(
    "authentication",
    "Splitwise rejected the session. Renew SPLITWISE_SESSION_COOKIE from a logged-in browser.",
  );

// Response fields follow https://github.com/splitwise/api-docs (schemas/), confirmed against
// the web session. Zod drops all
// other fields, so invite links, notification settings and the like never reach a tool result.
const id = z.number().int();
const user = z.object({
  id,
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  email: z.string().nullish(),
});
const person = user.omit({ email: true });
const balance = z.array(z.object({ currency_code: z.string(), amount: z.string() }));
const debts = z.array(
  z.object({ from: id, to: id, amount: z.string(), currency_code: z.string() }),
);
const group = z.object({
  id,
  name: z.string(),
  group_type: z.string().nullish(),
  updated_at: z.string().nullish(),
  simplify_by_default: z.boolean().nullish(),
  members: z.array(user.extend({ balance: balance.default([]) })).default([]),
  original_debts: debts.default([]),
  simplified_debts: debts.default([]),
});
const friend = user.extend({
  balance: balance.default([]),
  groups: z.array(z.object({ group_id: id, balance: balance.default([]) })).default([]),
  updated_at: z.string().nullish(),
});
const expense = z.object({
  id,
  group_id: id.nullish(),
  description: z.string(),
  details: z.string().nullish(),
  payment: z.boolean().nullish(),
  cost: z.string(),
  currency_code: z.string(),
  date: z.string(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  deleted_at: z.string().nullish(),
  repeat_interval: z.string().nullish(),
  category: z.object({ id, name: z.string() }).nullish(),
  created_by: person.nullish(),
  users: z
    .array(
      z.object({
        user_id: id,
        user: person.nullish(),
        paid_share: z.string(),
        owed_share: z.string(),
        net_balance: z.string(),
      }),
    )
    .default([]),
  repayments: z.array(z.object({ from: id, to: id, amount: z.string() })).default([]),
});
export type Expense = z.infer<typeof expense>;

const responses = {
  get_current_user: z.object({
    user: user.extend({ default_currency: z.string().nullish(), locale: z.string().nullish() }),
  }),
  get_groups: z.object({ groups: z.array(group) }),
  get_group: z.object({ group }),
  get_friends: z.object({ friends: z.array(friend) }),
  get_expenses: z.object({ expenses: z.array(expense) }),
  get_expense: z.object({ expense }),
};
type Operation = keyof typeof responses;

export type ExpenseSearch = {
  group_id?: number;
  dated_after?: string;
  dated_before?: string;
  query?: string;
  limit: number;
  offset: number;
};

const pageSize = 100;
/** One search reads at most this many expenses, then returns next_offset to continue. */
export const scanLimit = 500;

const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Reads the token from `<meta name="csrf-token" content="…">` in the application's page. */
export async function extractCsrfToken(page: Response): Promise<string | undefined> {
  let token: string | undefined;
  await new HTMLRewriter()
    .on('meta[name="csrf-token"]', {
      element(element) {
        token ??= element.getAttribute("content") || undefined;
      },
    })
    .transform(page)
    .text();
  return token;
}

export class SplitwiseClient {
  #session: string;
  #csrf?: Promise<string>;

  constructor(session: string) {
    this.#session = session;
  }

  async #get(url: URL, headers: Record<string, string>): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Cookie: `_splitwise_session=${this.#session}`, ...headers },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new SplitwiseError("upstream", "Splitwise is unreachable.");
    }
    if (response.status === 401) throw expired();
    if (response.status >= 300 && response.status < 400) return response;
    if (response.status === 403 || response.status === 404)
      throw new SplitwiseError("not_found", "Splitwise has no such item for this account.");
    if (!response.ok)
      throw new SplitwiseError("upstream", `Splitwise answered with HTTP ${response.status}.`);
    return response;
  }

  async #loadCsrf(): Promise<string> {
    let url = new URL("/", origin);
    // The page may redirect to the application, but never to another origin or the login.
    for (let hop = 0; hop < 4; hop++) {
      const response = await this.#get(url, { Accept: "text/html" });
      const location = response.headers.get("location");
      if (response.status >= 300) {
        const next = location && URL.canParse(location, url) ? new URL(location, url) : undefined;
        if (next?.origin !== origin)
          throw new SplitwiseError("upstream", "Splitwise redirected to an unexpected location.");
        if (/^\/(login|users\/sign_in)\b/.test(next.pathname)) throw expired();
        url = next;
        continue;
      }
      if (!response.headers.get("content-type")?.startsWith("text/html"))
        throw new SplitwiseError("validation", "Splitwise returned an unexpected page.");
      const token = await extractCsrfToken(response);
      if (!token)
        throw new SplitwiseError("validation", "The Splitwise page contains no CSRF token.");
      return token;
    }
    throw new SplitwiseError("upstream", "Splitwise redirected too often.");
  }

  /**
   * The logged-out page carries a CSRF token too, so a token does not prove a valid session.
   * The API does: it answers 401 without one.
   */
  async #api<T extends Operation>(
    operation: T,
    item?: number,
    query: Record<string, string> = {},
  ): Promise<z.infer<(typeof responses)[T]>> {
    this.#csrf ??= this.#loadCsrf();
    let token: string;
    try {
      token = await this.#csrf;
    } catch (error) {
      this.#csrf = undefined;
      throw error;
    }
    const url = new URL(`/api/v3.0/${operation}${item === undefined ? "" : `/${item}`}`, origin);
    url.search = new URLSearchParams(query).toString();
    const response = await this.#get(url, { Accept: "application/json", "X-CSRF-Token": token });
    if (response.status >= 300)
      throw new SplitwiseError("upstream", "Splitwise redirected an API request.");
    if (!response.headers.get("content-type")?.startsWith("application/json"))
      throw new SplitwiseError("validation", "Splitwise returned an unexpected content type.");
    const parsed = responses[operation].safeParse(await response.json().catch(() => undefined));
    if (!parsed.success)
      throw new SplitwiseError("validation", `Splitwise changed the response of ${operation}.`);
    return parsed.data as z.infer<(typeof responses)[T]>;
  }

  currentUser = async () => (await this.#api("get_current_user")).user;
  groups = async () => (await this.#api("get_groups")).groups;
  group = async (groupId: number) => (await this.#api("get_group", groupId)).group;
  friends = async () => (await this.#api("get_friends")).friends;
  expense = async (expenseId: number) => (await this.#api("get_expense", expenseId)).expense;

  /**
   * The web application requests get_expenses?visible=true&order=date, which leaves out
   * deleted expenses. Splitwise has no text search: that filter runs here, so offsets
   * count upstream expenses, not results.
   */
  async expenses({ query, limit, offset, group_id, dated_after, dated_before }: ExpenseSearch) {
    const needle = fold(query ?? "");
    const filter: Record<string, string> = { visible: "true", order: "date" };
    if (group_id !== undefined) filter.group_id = String(group_id);
    if (dated_after) filter.dated_after = dated_after;
    // Splitwise excludes the day given as dated_before.
    if (dated_before)
      filter.dated_before = new Date(Date.parse(dated_before) + 86_400_000)
        .toISOString()
        .slice(0, 10);
    const results: Expense[] = [];
    const end = offset + scanLimit;
    let position = offset;
    while (position < end) {
      const size = Math.min(pageSize, end - position);
      const { expenses } = await this.#api("get_expenses", undefined, {
        ...filter,
        limit: String(size),
        offset: String(position),
      });
      for (const item of expenses) {
        // Stop in front of the first match that no longer fits: next_offset points at it.
        const matches = [item.description, item.details, item.category?.name].some((text) =>
          fold(text ?? "").includes(needle),
        );
        if (matches && results.length === limit)
          return { expenses: results, next_offset: position };
        if (matches) results.push(item);
        position++;
      }
      if (expenses.length < size) return { expenses: results, next_offset: null };
    }
    return { expenses: results, next_offset: position };
  }
}
