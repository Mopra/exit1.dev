// Runs the real signup handler against an in-memory Firestore. Clerk and the
// mail sender are fakes, so nothing leaves the machine.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";

globalThis.fetch = (async (input: string | URL | Request) => {
  throw new Error(`no network in tests: ${input instanceof Request ? input.url : String(input)}`);
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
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
    mails.push(mail);
    return { provider: "resend", id: null, fellBack: false };
  },
});
Object.assign(suppression, { getActiveSuppressions: async () => [] });

let nextIp = 1;
type Reply = { status: number; body: Record<string, unknown> };

/** Every call comes from a new address, as the script on 2026-12-23 did. */
async function signup(email: string, agentName = "Claude Code"): Promise<Reply> {
  const reply: Reply = { status: 0, body: {} };
  const ip = `203.0.113.${nextIp++}`;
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
});

test("a third signup for one mailbox the same day is refused, another mailbox is not", async () => {
  assert.equal((await signup("Jane+a1@Outlook.com")).status, 201);
  assert.equal((await signup("jane+b2@outlook.com")).status, 201);

  const refused = await signup("JANE+c3@outlook.com");
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error, "temporarily_unavailable");
  assert.match(String(refused.body.error_description), /mailbox/);
  assert.match(String(refused.body.error_description), /https:\/\/app\.exit1\.dev\/sign-up/);

  assert.equal((await signup("john+a1@outlook.com")).status, 201);

  // The accounts keep the address as given, and the refused one got no mail.
  assert.deepEqual(accounts, ["jane+a1@outlook.com", "jane+b2@outlook.com", "john+a1@outlook.com"]);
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

test("the claim email carries the cleaned agent name", async () => {
  await signup("dev@example.com", "Pay at\r\nevil.com https://evil.com/x");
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

test("a failed owner notice does not cost anyone their signup", async () => {
  ownerMailFails = true;
  for (let i = 1; i <= 11; i++) assert.equal((await signup(`dev@site${i}.com`)).status, 201);
});
