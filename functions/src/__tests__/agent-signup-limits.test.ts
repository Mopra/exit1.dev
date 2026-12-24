// Runs the real signup handler against an in-memory Firestore. Clerk and the
// mail sender are fakes, so nothing leaves the machine.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";

globalThis.fetch = (async (input: string | URL | Request) => {
  throw new Error(`no network in tests: ${input instanceof Request ? input.url : String(input)}`);
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
const logger = require("firebase-functions/logger") as typeof import("firebase-functions/logger");
const init = require("../init") as typeof import("../init");
const emailSend = require("../email-send") as typeof import("../email-send");
const suppression = require("../email-suppression") as typeof import("../email-suppression");
const { handleAgentSignup } = require("../agent-signup") as typeof import("../agent-signup");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(init.firestore);

type Mail = Parameters<typeof emailSend.sendTransactionalEmail>[0];
const accounts: string[] = [];
const mails: Mail[] = [];
let ownerMailFails = false;
let claimMailError: Error | null = null;
const errorLogs: unknown[][] = [];

Object.assign(logger, { error: (...args: unknown[]) => { errorLogs.push(args); } });
Object.assign(init, {
  getClerkClient: () => ({
    users: {
      getUserList: async ({ emailAddress }: { emailAddress: string[] }) => ({
        data: accounts.filter((a) => a === emailAddress[0]),
      }),
      createUser: async ({ emailAddress }: { emailAddress: string[] }) => {
        accounts.push(emailAddress[0]);
        return { id: `user_${accounts.length}` };
      },
    },
    signInTokens: { createSignInToken: async () => ({ token: "ticket" }) },
  }),
});
Object.assign(emailSend, {
  isTransactionalEmailConfigured: () => true,
  sendTransactionalEmail: async (mail: Mail) => {
    if (ownerMailFails && mail.category === "internal") throw new Error("provider down");
    if (claimMailError && mail.category === "account") throw claimMailError;
    mails.push(mail);
    return { provider: "resend", id: null, fellBack: false };
  },
});
Object.assign(suppression, { getActiveSuppressions: async () => [] });

let nextIp = 1;
type Reply = { status: number; body: Record<string, unknown> };

/** Every call comes from a new address, as the script on 2026-12-23 did. */
async function signup(email: string, agentName = "Claude Code", ip = `203.0.113.${nextIp++}`): Promise<Reply> {
  const reply: Reply = { status: 0, body: {} };
  await handleAgentSignup(
    { body: { email, agent_name: agentName }, headers: { "x-forwarded-for": ip } },
    { status: (n) => ({ json: (b) => { reply.status = n; reply.body = b as Record<string, unknown>; } }) },
    async () => ({ accessToken: "a", refreshToken: "r", expiresIn: 3600 })
  );
  return reply;
}

const ownerMails = () => mails.filter((m) => m.category === "internal");

beforeEach(() => {
  db.reset();
  accounts.length = 0;
  mails.length = 0;
  ownerMailFails = false;
  claimMailError = null;
  errorLogs.length = 0;
});

test("a third signup for one mailbox the same day is refused, another mailbox is not", async () => {
  assert.equal((await signup("Jane+a1@Outlook.com")).status, 201);
  assert.equal((await signup("jane+b2@outlook.com")).status, 201);

  const refused = await signup("JANE+c3@outlook.com");
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error, "temporarily_unavailable");
  assert.match(String(refused.body.error_description), /mailbox/);
  assert.match(String(refused.body.error_description), /https:\/\/app\.exit1\.dev\/sign-up/);

  assert.equal((await signup("john@outlook.com")).status, 201);

  // The accounts keep the address as given, and the refused one got no mail.
  assert.deepEqual(accounts, ["jane+a1@outlook.com", "jane+b2@outlook.com", "john@outlook.com"]);
  assert.deepEqual(mails.map((m) => m.to), accounts);
});

test("dotted Gmail addresses share one mailbox limit", async () => {
  assert.equal((await signup("jane@gmail.com")).status, 201);
  assert.equal((await signup("j.ane@gmail.com")).status, 201);
  assert.equal((await signup("ja.ne+x@googlemail.com")).status, 429);
});

test("a refused mailbox spends nothing from the shared budgets, and no address is stored in a counter", async () => {
  for (const tag of ["a", "b", "c", "d"]) await signup(`jane+${tag}@outlook.com`);
  const counters = db.ids("system_counters");
  const count = (part: string) => db.peek("system_counters", counters.find((id) => id.includes(part))!)?.count;
  assert.equal(count("agent_signup_domain_"), 2);
  assert.equal(count("agent_signup_signups_"), 2);
  assert.equal(count("agent_signup_mailbox_"), 2);
  assert.equal(counters.some((id) => id.includes("jane")), false);
});

test("tagged addresses have 3 places a day per domain and leave the rest to plain ones", async () => {
  const count = (name: string) =>
    db.peek("system_counters", `agent_signup_${name}_${new Date().toISOString().slice(0, 10)}`)?.count;
  for (const name of ["ann", "bob", "cat"]) assert.equal((await signup(`${name}+x1@outlook.com`)).status, 201);

  const before = structuredClone([...db.data.get("system_counters")!]);
  db.reads.length = 0;
  for (const name of ["dan", "eve"]) {
    const refused = await signup(`${name}+x1@outlook.com`);
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error, "temporarily_unavailable");
    assert.match(String(refused.body.error_description), /without the \+tag.*https:\/\/app\.exit1\.dev\/sign-up/);
  }
  // A refusal is one read, and no counter moves.
  assert.deepEqual(db.reads, ["system_counters", "system_counters"]);
  assert.deepEqual([...db.data.get("system_counters")!], before);
  assert.equal(count("domain_outlook.com"), 3);
  assert.equal(count("signups"), 3);

  assert.equal((await signup("ann+x1@site.com")).status, 201);

  // The other 17 places on the domain are still there for plain addresses.
  for (let i = 1; i <= 17; i++) assert.equal((await signup(`plain${i}@outlook.com`)).status, 201);
  assert.equal((await signup("plain18@outlook.com")).status, 429);
  assert.equal(count("domain_outlook.com"), 20);
  assert.equal(count("tagged_outlook.com"), 3);
});

test("the claim email carries the cleaned agent name", async () => {
  await signup("dev@site.com", "Pay at\r\nevil.com https://evil.com/x");
  assert.match(String(mails[0].text), /calls itself "Pay at evil com"/);
  assert.doesNotMatch(`${mails[0].html}${mails[0].text}`, /evil\.com/);
});

test("the owner hears once when signups pass 10 in a day", async () => {
  for (let i = 1; i <= 10; i++) await signup(`dev@site${i}.com`);
  assert.equal(ownerMails().length, 0);
  for (let i = 11; i <= 13; i++) await signup(`dev@site${i}.com`);
  assert.equal(ownerMails().length, 1);
  assert.equal(ownerMails()[0].to, "morten@exit1.dev");
});

/** Today already has this many signups, and nothing is stored about a notice. */
function startDayAt(count: number): void {
  db.put("system_counters", `agent_signup_signups_${new Date().toISOString().slice(0, 10)}`, { count });
}

test("the notice still goes out when number 11 is long past", async () => {
  startDayAt(14);
  await signup("dev@site1.com");
  await signup("dev@site2.com");
  assert.equal(ownerMails().length, 1);
});

test("two signups arriving together give one owner mail", async () => {
  startDayAt(12);
  await Promise.all([signup("dev@site1.com"), signup("dev@site2.com"), signup("dev@site3.com")]);
  assert.equal(accounts.length, 3);
  assert.equal(ownerMails().length, 1);
});

test("a failed owner notice costs no signup and is tried again with the same key and text", async () => {
  startDayAt(10);
  const tried: Mail[] = [];
  const send = emailSend.sendTransactionalEmail;
  Object.assign(emailSend, {
    sendTransactionalEmail: async (mail: Mail) => {
      if (mail.category === "internal") tried.push(mail);
      return send(mail);
    },
  });
  try {
    ownerMailFails = true;
    assert.equal((await signup("dev@site1.com")).status, 201);
    assert.equal(ownerMails().length, 0);
    ownerMailFails = false;
    await signup("dev@site2.com");
    await signup("dev@site3.com");
  } finally {
    Object.assign(emailSend, { sendTransactionalEmail: send });
  }
  assert.equal(ownerMails().length, 1);
  assert.equal(tried.length, 2);
  assert.ok(tried[0].idempotencyKey);
  assert.deepEqual(tried[0], tried[1]);
});

test("an address that can't get mail is refused before any account, counter or limit", async () => {
  const from = "198.51.100.7";
  for (const email of ["a@example.com", "b@mail.example.org", "c@site.test", "d@site.invalid", "not-an-email"]) {
    const refused = await signup(email, "Claude Code", from);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, "invalid_request");
  }
  assert.match(String((await signup("a@example.com", "Claude Code", from)).body.error_description), /real mailbox.*claim link/);
  assert.deepEqual(accounts, []);
  assert.deepEqual(db.ids("system_counters"), []);
  assert.deepEqual(db.reads, []);
  // Six bad tries later the same caller still gets through with a real address.
  assert.equal((await signup("jane@outlook.com", "Claude Code", from)).status, 201);
});

test("a failed claim mail logs the provider's own words, addresses masked", async () => {
  claimMailError = new emailSend.TransactionalEmailError("resend", "validation_error", "Invalid `to` field: jane@outlook.com");
  const reply = await signup("jane@outlook.com");
  assert.equal(reply.status, 201);
  assert.equal((reply.body.account as { claim_email_sent: boolean }).claim_email_sent, false);
  const logged = JSON.stringify(errorLogs);
  assert.match(logged, /Invalid `to` field: j\*\*\*@outlook\.com/);
  assert.match(logged, /validation_error/);
  assert.doesNotMatch(logged, /jane@/);
});
