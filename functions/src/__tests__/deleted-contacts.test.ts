// Account deletion also erases the email contact. Clerk, Resend and Day3 are a
// stubbed fetch here; Firestore is the in-memory stand-in.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";

process.env.CLERK_SECRET_KEY_PROD = "sk_test_prod";
process.env.CLERK_SECRET_KEY_DEV = "";

let db = new FakeFirestore();
let calls: string[] = [];
/** Addresses Clerk still has a user for. */
let clerkHas: string[] = [];
let clerkDown = false;
let resendStatus: number[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (url.hostname === "api.clerk.com") {
    if (clerkDown) return json({ errors: [{ code: "oops", message: "down" }] }, 500);
    const hits = url.searchParams.getAll("email_address").filter((e) => clerkHas.includes(e));
    if (url.pathname.endsWith("/count")) return json({ object: "total_count", total_count: hits.length });
    return json(hits.map((e, i) => ({
      object: "user", id: `user_${i}`, public_metadata: {}, email_addresses: [], phone_numbers: [], web3_wallets: [], external_accounts: [], username: e,
    })));
  }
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
const { deleteDataOfGoneUser } = require("../users") as typeof import("../users");
/* eslint-enable @typescript-eslint/no-require-imports */

const resendCalls = () => calls.filter((c) => c.includes("resend"));

beforeEach(() => {
  db = new FakeFirestore();
  db.install(firestore);
  calls = [];
  clerkHas = [];
  clerkDown = false;
  resendStatus = [];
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

test("deleted in the Clerk dashboard: only addresses without a Clerk user are erased", async () => {
  db.put("emailSettings", "user_gone", { recipients: ["Gone@a.com", "colleague@a.com"] });
  db.put("emailSettings", "user_other", { recipients: ["other@a.com"] });
  db.put("userMigrations", "gone@a.com", { instance: "prod" });
  db.put("userMigrations", "colleague@a.com", { instance: "prod" });
  clerkHas = ["colleague@a.com"];
  await deleteDataOfGoneUser("user_gone");
  assert.deepEqual(resendCalls(), ["DELETE api.resend.com/contacts/gone@a.com"]);
  assert.equal(calls.length, 2);
  assert.deepEqual(db.ids("emailSettings"), ["user_other"]);
  assert.deepEqual(db.ids("userMigrations"), ["colleague@a.com"]);
  // The event is often delivered again, also after an in-app deletion.
  calls = [];
  await deleteDataOfGoneUser("user_gone");
  assert.deepEqual(calls, []);
});

test("no answer from Clerk erases no contact, and the data still goes", async () => {
  db.put("emailSettings", "user_gone", { recipients: ["gone@a.com"] });
  clerkDown = true;
  await deleteDataOfGoneUser("user_gone");
  assert.deepEqual(calls, []);
  assert.deepEqual(db.ids("emailSettings"), []);
});
