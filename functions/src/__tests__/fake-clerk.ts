// A Clerk that lives in this process: the real SDK runs against a stubbed fetch.
// Load it before "../init".

const DAY = 24 * 60 * 60 * 1000;

export const item = (slug: string, status: string, extra: object = {}) => ({
  object: "commerce_subscription_item", id: `csub_item_${slug}`, status, plan: { id: slug, slug, name: slug },
  period_start: 1, period_end: Date.now() + 20 * DAY, created_at: Date.now() - 10 * DAY, updated_at: Date.now(), ...extra,
});
export const FREE = [item("free_user", "active", { period_end: null })];

type Mode = "ok" | "error" | "rate_limited" | "hangs" | "not_found";

export const clerk = {
  users: "ok" as Mode,
  billing: "ok" as Mode,
  metadata: {} as Record<string, unknown>,
  items: FREE as unknown[],
  calls: 0,
  /** Runs before each billing answer, so a test can change things between two lookups. */
  onBilling: null as null | ((nth: number) => unknown),
  billingCalls: 0,
  /** Who the user list returns. It keeps working when single lookups fail. */
  userList: [] as string[],
};

export function resetClerk(): void {
  Object.assign(clerk, { users: "ok", billing: "ok", metadata: {}, items: FREE, calls: 0, onBilling: null, billingCalls: 0, userList: [] });
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const userJson = (id: string) => ({
  object: "user", id, public_metadata: clerk.metadata,
  email_addresses: [], phone_numbers: [], web3_wallets: [], external_accounts: [],
});

export function installFakeClerk(): void {
  process.env.CLERK_SECRET_KEY_PROD = "sk_test_prod";
  process.env.CLERK_SECRET_KEY_DEV = "";
  process.env.RESEND_API_KEY = "";
  process.env.DAY3_API_KEY = "";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.clerk.com") throw new Error(`no network in tests: ${url}`);
    clerk.calls++;
    const isBilling = url.pathname.includes("/billing/");
    if (isBilling) {
      clerk.billingCalls++;
      await clerk.onBilling?.(clerk.billingCalls);
    }
    const isList = /\/users(\/count)?$/.test(url.pathname);
    const mode = isBilling ? clerk.billing : isList ? "ok" : clerk.users;
    if (mode === "hangs") return new Promise<Response>(() => undefined);
    if (mode === "error") return reply({ errors: [{ code: "oops", message: "down" }] }, 500);
    if (mode === "rate_limited") return reply({ errors: [{ code: "too_many_requests", message: "slow down" }] }, 429);
    if (mode === "not_found") return reply({ errors: [{ code: "resource_not_found", message: "not found" }] }, 404);
    if (url.pathname.endsWith("/users/count")) return reply({ object: "total_count", total_count: clerk.userList.length });
    if (url.pathname.endsWith("/users")) return reply(clerk.userList.map((id) => userJson(id)));
    if (isBilling) return reply({ object: "commerce_subscription", id: "csub_1", status: "active", subscription_items: clerk.items });
    return reply(userJson(url.pathname.split("/").pop()!));
  }) as typeof fetch;

  // The wait before a second lookup (4 s) and the lookup deadline (5 s) are real in production.
  const real = globalThis.setTimeout;
  const short: Record<number, number> = { 4000: 0, 5000: 200 };
  globalThis.setTimeout = ((fn: () => void, ms = 0) => real(fn, short[ms] ?? ms)) as typeof setTimeout;
}
