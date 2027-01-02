// Account deletion also erases the email contact. Clerk, Resend and Day3 are a
// stubbed fetch here; Firestore is the in-memory stand-in.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";

process.env.CLERK_SECRET_KEY_PROD = "sk_test_prod";
process.env.CLERK_SECRET_KEY_DEV = "sk_test_dev";

let db = new FakeFirestore();
let calls: string[] = [];
/** Addresses Clerk still has a user for. */
let clerkHas: string[] = [];
/** The same for the dev instance. */
let devHas: string[] = [];
/** User ids that still exist in production. */
let clerkUsers: string[] = [];
/** What the providers hold, by address. */
let resendContacts: Record<string, { unsubscribed?: boolean; signup?: string }> = {};
let day3Contacts: Record<string, { status?: string; signup?: string }> = {};
let day3Down = false;
let clerkDown = false;
let loginDeleteFails = false;
let resendStatus: number[] = [];
let optOutsAtDelete: number[] = [];
/** Bodies of what was sent to the providers, by host. */
let sent: Record<string, Array<Record<string, unknown>>> = {};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (url.hostname === "api.clerk.com") {
    if (clerkDown) return json({ errors: [{ code: "oops", message: "down" }] }, 500);
    const isDev = String(new Headers(input instanceof Request ? input.headers : init?.headers).get("authorization")).includes("sk_test_dev");
    const single = url.pathname.match(/\/users\/(user_\w+)$/)?.[1];
    if (single) {
      if (isDev || !clerkUsers.includes(single)) return json({ errors: [{ code: "resource_not_found", message: "not found" }] }, 404);
      if (method === "DELETE") {
        if (loginDeleteFails) return json({ errors: [{ code: "oops", message: "no" }] }, 500);
        clerkUsers = clerkUsers.filter((id) => id !== single);
        clerkHas = clerkHas.filter((e) => e !== "ada@a.com");
        calls.push("DELETE login");
        return json({ object: "user", id: single, deleted: true });
      }
      return json({
        object: "user", id: single, public_metadata: {}, primary_email_address_id: "e1", phone_numbers: [], web3_wallets: [], external_accounts: [],
        email_addresses: [{ object: "email_address", id: "e1", email_address: "ada@a.com", linked_to: [] }],
      });
    }
    if (url.pathname.includes("/billing/")) return json({ errors: [{ code: "resource_not_found", message: "none" }] }, 404);
    const hits = url.searchParams.getAll("email_address").filter((e) => (isDev ? devHas : clerkHas).includes(e));
    if (url.pathname.endsWith("/count")) return json({ object: "total_count", total_count: hits.length });
    return json(hits.map((e, i) => ({
      object: "user", id: `user_${i}`, public_metadata: {}, email_addresses: [], phone_numbers: [], web3_wallets: [], external_accounts: [], username: e,
    })));
  }
  const address = decodeURIComponent(url.pathname.split("/").pop()!);
  if (method === "GET" && url.hostname === "api.resend.com") {
    const c = resendContacts[address];
    if (!c) return json({ name: "not_found", statusCode: 404, message: "Contact not found" }, 404);
    return json({ object: "contact", id: "1", email: address, unsubscribed: c.unsubscribed ?? false, properties: c.signup ? { signup_date: { type: "string", value: c.signup } } : {} });
  }
  if (method === "GET") {
    if (day3Down) return json({ error: { code: "forbidden", message: "no" } }, 403);
    const c = day3Contacts[address];
    if (!c) return json({ error: { code: "not_found", message: "no" } }, 404);
    return json({ id: "1", email: address, status: c.status ?? "subscribed", attributes: c.signup ? { signup_date: c.signup } : {} });
  }
  // The opt-out is kept before the contact goes.
  if (method === "DELETE") optOutsAtDelete.push(db.ids("marketingOptOuts").length);
  if (typeof init?.body === "string") (sent[url.hostname] ??= []).push(JSON.parse(init.body) as Record<string, unknown>);
  calls.push(`${method} ${url.hostname}${url.pathname}`);
  if (url.hostname === "api.resend.com") {
    const status = resendStatus.shift() ?? 200;
    return status === 200
      ? json({ object: "contact", deleted: true })
      : json({ name: "x", statusCode: status, message: status === 404 ? "Contact not found" : "broken" }, status);
  }
  return json({ object: "contact" });
}) as typeof fetch;

// After the stub: the Clerk client keeps the fetch it finds when it loads.
/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { deleteContactFromProviders } = require("../contact-sync") as typeof import("../contact-sync");
const { deleteResendContact } = require("../resend-sync") as typeof import("../resend-sync");
const { deleteDataOfGoneUser, deleteUserAccount } = require("../users") as typeof import("../users");
const { erasePendingContacts, retryPendingErasures, savePendingErasure } = require("../contact-erasure") as typeof import("../contact-erasure");
const { clearSuppressionCacheForTests, isEmailSuppressedCached } = require("../email-suppression") as typeof import("../email-suppression");
const { syncSignupToEmailProviders } = require("../clerk-webhook") as typeof import("../clerk-webhook");
/* eslint-enable @typescript-eslint/no-require-imports */

const resendCalls = () => calls.filter((c) => c.includes("resend"));

beforeEach(() => {
  db = new FakeFirestore();
  db.install(firestore);
  calls = [];
  clerkHas = [];
  devHas = [];
  clerkUsers = [];
  clerkDown = false;
  loginDeleteFails = false;
  resendStatus = [];
  optOutsAtDelete = [];
  sent = {};
  resendContacts = {};
  day3Contacts = {};
  day3Down = false;
  clearSuppressionCacheForTests();
  process.env.CLERK_SECRET_KEY_DEV = "sk_test_dev";
  process.env.RESEND_API_KEY = "re_test";
  process.env.DAY3_API_KEY = "d3_test";
});

test("one delete per provider, for that address", async () => {
  const result = await deleteContactFromProviders({ email: "ada@a.com", resendApiKey: "re", day3ApiKey: "d3", userId: "user_a" });
  assert.deepEqual([result.resend.success, result.day3.success], [true, true]);
  assert.deepEqual(resendCalls(), ["DELETE api.resend.com/contacts/ada@a.com"]);
  assert.equal(calls.length, 2);
  assert.match(calls.find((c) => c.includes("day3"))!, /^DELETE .*\/contacts\/ada%40a\.com$/);
});

test("a contact that is gone already is a success, and a failure is tried three times", async () => {
  resendStatus = [404];
  assert.deepEqual(await deleteResendContact("re", "ada@a.com"), { success: true });
  calls = [];
  resendStatus = [500, 500, 500];
  const result = await deleteContactFromProviders({ email: "ada@a.com", resendApiKey: "re", day3ApiKey: undefined });
  assert.deepEqual(result.resend, { attempted: true, success: false, error: "broken" });
  assert.equal(result.day3.attempted, false);
  assert.equal(calls.length, 3);
});

test("an odd address can't change the path, and an empty one sends nothing", async () => {
  await deleteResendContact("re", "a/../b?x#y@a.com");
  assert.deepEqual(calls, ["DELETE api.resend.com/contacts/a%2F..%2Fb%3Fx%23y@a.com"]);
  calls = [];
  for (const bad of ["", "  ", "contacts"]) assert.equal((await deleteResendContact("re", bad)).success, false);
  assert.deepEqual(calls, []);
});

const DAY = 24 * 60 * 60 * 1000;
const PENDING = "pendingContactErasures";
const SIGNUP = Date.UTC(2026, 10, 5, 12);
const pendingEmails = (uid: string) => (db.peek(PENDING, uid)?.addresses as Array<{ email: string }> | undefined)?.map((a) => a.email);
const own = (email: string) => [{ email, own: true }];
const deleteAccount = (uid: string) => (deleteUserAccount as unknown as { run(r: unknown): Promise<{ clerkDeleted: boolean }> })
  .run({ auth: { uid, token: {} }, data: {}, rawRequest: { headers: {} }, acceptsStreaming: false });

test("deleted in the app: the contact goes after the login, and nothing stays pending", async () => {
  clerkUsers = ["user_ada", "user_bob"];
  clerkHas = ["ada@a.com", "bob@a.com"];
  day3Contacts = { "ada@a.com": {} };
  db.put("users", "user_ada", {});
  db.put("users", "user_bob", {});
  db.put("userMigrations", "ada@a.com", {});
  db.put("userMigrations", "bob@a.com", {});
  assert.equal((await deleteAccount("user_ada")).clerkDeleted, true);
  const order = calls.filter((c) => c.startsWith("DELETE"));
  assert.equal(order[0], "DELETE login");
  assert.equal(order.length, 3);
  assert.ok(order.slice(1).every((c) => /ada(@|%40)a\.com$/.test(c)));
  assert.deepEqual(db.ids(PENDING), []);
  assert.deepEqual(db.ids("marketingOptOuts"), []);
  assert.deepEqual([db.ids("users"), db.ids("userMigrations")], [["user_bob"], ["bob@a.com"]]);
});

test("deleted in the app, but the login stays: so does the contact, and the note goes after three days", async () => {
  clerkUsers = ["user_ada"];
  clerkHas = ["ada@a.com"];
  loginDeleteFails = true;
  assert.equal((await deleteAccount("user_ada")).clerkDeleted, false);
  assert.deepEqual(calls.filter((c) => c.startsWith("DELETE")), []);
  assert.deepEqual(pendingEmails("user_ada"), ["ada@a.com"]);
  assert.equal((await retryPendingErasures()).waiting, 1);
  assert.equal((await retryPendingErasures(Date.now() + 4 * DAY)).dropped, 1);
  assert.deepEqual(calls.filter((c) => c.startsWith("DELETE")), []);
  assert.deepEqual(db.ids(PENDING), []);
});

test("deleted in the Clerk dashboard: only addresses shown to be theirs are erased", async () => {
  db.put("users", "user_gone", { acquisition: { signedUpAt: SIGNUP } });
  db.put("emailSettings", "user_gone", { recipients: ["Gone@a.com", "colleague@a.com", "devuser@a.com", "team@a.com", "Ops <ops@a.com>"] });
  db.put("public_monitor_follows", "f1", { userId: "user_gone", email: "followed@a.com" });
  db.put("public_monitor_follows", "f2", { userId: "user_other", email: "other@a.com" });
  db.put("emailSettings", "user_other", { recipients: ["other@a.com"] });
  db.put("userMigrations", "gone@a.com", {});
  db.put("userMigrations", "team@a.com", {});
  const signup = "2026-11-05";
  clerkHas = ["colleague@a.com"];
  devHas = ["devuser@a.com"];
  // The same sign-up day does not help when somebody has the address.
  resendContacts = { "gone@a.com": { signup }, "colleague@a.com": { signup }, "devuser@a.com": { signup }, "team@a.com": { signup: "2025-01-01" }, "ops@a.com": {} };
  await deleteDataOfGoneUser("user_gone");
  assert.deepEqual(calls, [], "the nightly job does it");
  assert.deepEqual(db.ids("emailSettings"), ["user_other"]);

  const result = await retryPendingErasures();
  assert.deepEqual(resendCalls(), ["DELETE api.resend.com/contacts/followed@a.com", "DELETE api.resend.com/contacts/gone@a.com"]);
  assert.deepEqual(result, { erased: 2, dropped: 4, waiting: 0, errors: [] });
  assert.deepEqual(db.ids(PENDING), []);
  assert.deepEqual(db.ids("userMigrations"), ["team@a.com"]);
  // The event is often delivered again.
  calls = [];
  await deleteDataOfGoneUser("user_gone");
  await retryPendingErasures();
  assert.deepEqual(calls, []);
});

for (const [where, set] of [
  ["Resend", () => { resendContacts = { "ada@a.com": { unsubscribed: true } }; }],
  ["Day3", () => { day3Contacts = { "ada@a.com": { status: "unsubscribed" } }; }],
] as const) {
  test(`an opt-out in ${where} is on our own list before the contact goes, and is counted once`, async () => {
    set();
    await savePendingErasure("user_ada", own("ada@a.com"), null);
    resendStatus = [500, 500, 500];
    await erasePendingContacts("user_ada");
    await erasePendingContacts("user_ada");
    assert.ok(optOutsAtDelete.length > 0 && optOutsAtDelete.every((n) => n === 1));
    assert.deepEqual(db.ids("marketingOptOuts"), ["ada%40a.com"]);
    // The bounce list blocks alerts, so an opt-out may never end up there.
    assert.deepEqual(db.ids("emailSuppressions"), []);
    assert.deepEqual(db.ids(PENDING), []);
  });
}

test("when the opt-out can't be read or kept, the contact stays and is pending", async () => {
  await savePendingErasure("user_ada", own("ada@a.com"), null);
  day3Down = true;
  assert.match((await erasePendingContacts("user_ada")).errors[0], /Day3 lookup failed/);
  day3Down = false;
  day3Contacts = { "ada@a.com": { status: "unsubscribed" } };
  db.beforeNextCommitTo("marketingOptOuts", async () => { throw new Error("no Firestore"); });
  assert.match((await erasePendingContacts("user_ada")).errors[0], /no Firestore/);
  assert.deepEqual(calls, []);
  assert.deepEqual(pendingEmails("user_ada"), ["ada@a.com"]);
});

test("an erasure that failed is done by the next run, and only what is left is asked again", async () => {
  await savePendingErasure("user_ada", [...own("one@a.com"), ...own("two@a.com")], null);
  resendStatus = [500, 500, 500, 200];
  const first = await retryPendingErasures();
  assert.deepEqual([first.erased, first.errors], [1, ["Resend delete failed: broken"]]);
  assert.deepEqual(pendingEmails("user_ada"), ["one@a.com"]);
  calls = [];
  assert.equal((await retryPendingErasures()).erased, 1);
  assert.deepEqual(resendCalls(), ["DELETE api.resend.com/contacts/one@a.com"]);
  assert.deepEqual(db.ids(PENDING), []);
});

test("no answer from Clerk, or a missing key, erases nothing and keeps the note", async () => {
  await savePendingErasure("user_ada", own("ada@a.com"), null);
  clerkDown = true;
  assert.equal((await retryPendingErasures()).errors.length, 1);
  clerkDown = false;
  process.env.CLERK_SECRET_KEY_DEV = "";
  assert.match((await retryPendingErasures()).errors[0], /No dev Clerk key/);
  process.env.CLERK_SECRET_KEY_DEV = "sk_test_dev";
  process.env.DAY3_API_KEY = "";
  assert.match((await retryPendingErasures()).errors[0], /No key for Resend or Day3/);
  assert.deepEqual(calls, []);
  assert.deepEqual(pendingEmails("user_ada"), ["ada@a.com"]);
});

test("their own address in use again: asked for three days, then it is the new account's", async () => {
  await savePendingErasure("user_ada", own("ada@a.com"), null);
  clerkHas = ["ada@a.com"];
  assert.equal((await retryPendingErasures()).waiting, 1);
  assert.equal((await retryPendingErasures(Date.now() + 4 * DAY)).dropped, 1);
  assert.deepEqual(calls, []);
  assert.deepEqual(db.ids(PENDING), []);
});

const signUp = (email: string) =>
  syncSignupToEmailProviders({ userId: "user_new", email, firstName: null, lastName: null, createdAt: SIGNUP });

test("back after an opt-out: alerts are sent, and the new contact starts opted out of marketing", async () => {
  day3Contacts = { "ada@a.com": { status: "unsubscribed" } };
  await savePendingErasure("user_ada", own("ada@a.com"), null);
  await erasePendingContacts("user_ada");
  assert.equal(await isEmailSuppressedCached("ada@a.com"), false);
  calls = [];
  sent = {};
  await signUp("Ada@a.com");
  assert.deepEqual(resendCalls(), ["POST api.resend.com/contacts"]);
  assert.equal(sent["api.resend.com"][0].unsubscribed, true);
  const day3Host = Object.keys(sent).find((host) => host.includes("day3"))!;
  assert.equal(sent[day3Host][0].status, "unsubscribed");
});

test("any other new signup gets no opt-out and no opt-in written", async () => {
  await signUp("new@a.com");
  for (const bodies of Object.values(sent)) for (const body of bodies) {
    assert.equal("unsubscribed" in body, false);
    assert.equal("status" in body, false);
  }
  assert.ok(resendCalls().length > 1, "topics and the sign-up event");
});

test("deleted on the admin page first, in Clerk later: the contact is still found", async () => {
  clerkUsers = ["user_ada"];
  clerkHas = ["ada@a.com"];
  db.put("users", "user_ada", {});
  await deleteDataOfGoneUser("user_ada", "ada@a.com");
  assert.equal((await retryPendingErasures()).waiting, 1);
  clerkUsers = [];
  clerkHas = [];
  await deleteDataOfGoneUser("user_ada");
  assert.equal((await retryPendingErasures()).erased, 1);
  assert.deepEqual(resendCalls(), ["DELETE api.resend.com/contacts/ada@a.com"]);
});
