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
const { handleAgentSignup, forgetAgentSignupRefusalsForTests, rememberedAgentSignupRefusalsForTests } = require("../agent-signup") as typeof import("../agent-signup");
const countersRepo = require("../system-counters-repo") as typeof import("../system-counters-repo");
const { createHash } = require("crypto") as typeof import("crypto");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(init.firestore);

type Mail = Parameters<typeof emailSend.sendTransactionalEmail>[0];
const accounts: string[] = [];
const mails: Mail[] = [];
let ownerMailFails = false;
let claimMailError: Error | null = null;
/** What the fake Clerk throws from createUser, when set. */
let createUserError: unknown = null;
/** How the owner's mail behaves: sent at once, or never finished. */
let ownerMailHangs = false;
const errorLogs: unknown[][] = [];

Object.assign(logger, { error: (...args: unknown[]) => { errorLogs.push(args); } });
Object.assign(init, {
  getClerkClient: () => ({
    users: {
      getUserList: async ({ emailAddress }: { emailAddress: string[] }) => ({
        data: accounts.filter((a) => a === emailAddress[0]),
      }),
      createUser: async ({ emailAddress }: { emailAddress: string[] }) => {
        if (createUserError) throw createUserError;
        accounts.push(emailAddress[0]);
        return { id: `user_${accounts.length}` };
      },
      deleteUser: async () => undefined,
    },
    // deleteUser is only reached when a signup is rolled back.
    signInTokens: { createSignInToken: async () => ({ token: "ticket" }) },
  }),
});
Object.assign(emailSend, {
  isTransactionalEmailConfigured: () => true,
  sendTransactionalEmail: async (mail: Mail) => {
    if (ownerMailHangs && mail.category === "internal") await new Promise(() => undefined);
    if (ownerMailFails && mail.category === "internal") throw new Error("provider down");
    if (claimMailError && mail.category === "account") throw claimMailError;
    mails.push(mail);
    return { provider: "resend", id: null, fellBack: false };
  },
});
Object.assign(suppression, { getActiveSuppressions: async () => [] });

const HOUR = 60 * 60 * 1000;
/** A Sunday at midnight UTC. The handler reads this clock, never the real one. */
const DAY_START = Date.UTC(2027, 0, 10);
let nowMs = DAY_START;
const today = () => new Date(nowMs).toISOString().slice(0, 10);

let nextIp = 1;
type Reply = { status: number; body: Record<string, unknown>; headers: Record<string, string> };

/** Every call comes from a new network, as the script on 2026-12-23 did. */
function newNetworkIp(): string {
  const n = nextIp++;
  return `198.${18 + (Math.floor(n / 256) % 2)}.${n % 256}.7`;
}

/** The route makes 5 accounts an hour for everyone, so a test that needs more moves on an hour. */
const nextHour = () => { nowMs += HOUR; };

async function signup(email: string, agentName = "Claude Code", ip = newNetworkIp()): Promise<Reply> {
  const reply: Reply = { status: 0, body: {}, headers: {} };
  await handleAgentSignup(
    { body: { email, agent_name: agentName }, headers: { "x-forwarded-for": ip } },
    {
      status: (n) => ({ json: (b) => { reply.status = n; reply.body = b as Record<string, unknown>; } }),
      set: (name, value) => { reply.headers[name] = value; },
    },
    async () => ({ accessToken: "a", refreshToken: "r", expiresIn: 3600 }),
    () => nowMs
  );
  return reply;
}

/** An email domain as it stands in a counter id: hashed, never in clear. */
const dk = (domain: string): string => createHash("sha256").update(domain).digest("hex").slice(0, 24);

const ownerMails = () => mails.filter((m) => m.category === "internal");

beforeEach(() => {
  db.reset();
  forgetAgentSignupRefusalsForTests();
  nowMs = DAY_START;
  accounts.length = 0;
  mails.length = 0;
  ownerMailFails = false;
  claimMailError = null;
  createUserError = null;
  ownerMailHangs = false;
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
  const count = (name: string) => db.peek("system_counters", `agent_signup_${name}_${today()}`)?.count;
  for (const name of ["ann", "bob", "cat"]) assert.equal((await signup(`${name}+x1@outlook.com`)).status, 201);

  const before = structuredClone([...db.data.get("system_counters")!]);
  db.reads.length = 0;
  for (const name of ["dan", "eve"]) {
    const refused = await signup(`${name}+x1@outlook.com`);
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error, "temporarily_unavailable");
    assert.match(String(refused.body.error_description), /without the \+tag.*https:\/\/app\.exit1\.dev\/sign-up/);
  }
  // A refusal is one look at the ten counters, and no counter moves. No domain is in a counter name.
  assert.equal(db.ids("system_counters").some((id) => id.includes("outlook")), false);
  assert.equal(db.reads.length, 20);
  assert.deepEqual([...db.data.get("system_counters")!], before);
  assert.equal(count(`domain_${dk("outlook.com")}`), 3);
  assert.equal(count("signups"), 3);

  // The other 2 places on the domain are still there for plain addresses.
  // The second waits an hour: one domain gets its first account and 3 more in an hour.
  assert.equal((await signup("plain1@outlook.com")).status, 201);
  const repeat = await signup("plain2@outlook.com");
  assert.equal(repeat.status, 429);
  assert.match(String(repeat.body.error_description), /already signed up today are at this hour's limit/);
  nextHour();
  assert.equal((await signup("plain2@outlook.com")).status, 201);
  nextHour();
  const full = await signup("plain3@outlook.com");
  assert.equal(full.status, 429);
  assert.match(String(full.body.error_description), /this email domain/);
  assert.equal(count(`domain_${dk("outlook.com")}`), 5);
  assert.equal(count(`tagged_${dk("outlook.com")}`), 3);
  // Another domain is not held up.
  assert.equal((await signup("ann+x1@site.com")).status, 201);
});

test("the claim email carries the cleaned agent name", async () => {
  await signup("dev@site.com", "Pay at\r\nevil.com https://evil.com/x");
  assert.match(String(mails[0].text), /calls itself "Pay at evil com"/);
  assert.doesNotMatch(`${mails[0].html}${mails[0].text}`, /evil\.com/);
});

test("the owner hears once when signups pass 10 in a day", async () => {
  for (let i = 1; i <= 10; i++) {
    if (i === 6) nextHour();
    await signup(`dev@site${i}.com`);
  }
  assert.equal(ownerMails().length, 0);
  nextHour();
  for (let i = 11; i <= 12; i++) assert.equal((await signup(`dev@site${i}.com`)).status, 201);
  assert.equal(ownerMails().length, 1);
  assert.equal(ownerMails()[0].to, "morten@exit1.dev");
  assert.match(String(ownerMails()[0].subject), /more than 10 agent signups/);
});

/** Today already has this many signups, and nothing is stored about a notice. */
function startDayAt(count: number): void {
  db.put("system_counters", `agent_signup_signups_${today()}`, { count });
}

test("the notice still goes out when number 11 is long past", async () => {
  startDayAt(11);
  assert.equal((await signup("dev@site1.com")).status, 201);
  assert.equal(ownerMails().length, 1);
});

test("two signups arriving together give one owner mail", async () => {
  startDayAt(9);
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
    // The failed try holds the claim for 5 minutes. Then the next signup sends.
    nowMs += 5 * 60 * 1000;
    assert.equal((await signup("dev@site2.com")).status, 201);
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
  assert.match(logged, /Invalid `to` field: j\*\*\*@\*\*\*/);
  assert.doesNotMatch(logged, /outlook/);
  assert.match(logged, /validation_error/);
  assert.doesNotMatch(logged, /jane@/);
});

// ── The limits that hold whatever the addresses: Retry-After, the ceilings, the networks ──

const counterIds = (part: string) => db.ids("system_counters").filter((id) => id.includes(part));

test("a signup that goes through answers exactly as before, with no Retry-After", async () => {
  const reply = await signup("Jane@Outlook.com");
  assert.equal(reply.status, 201);
  assert.deepEqual(reply.headers, {});
  assert.deepEqual(reply.body, {
    access_token: "a",
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: "r",
    scope: String(reply.body.scope),
    account: { email: "jane@outlook.com", status: "unclaimed", claim_email_sent: true },
    mcp_url: "https://app.exit1.dev/mcp/v1",
    api_base: String(reply.body.api_base),
    next_steps: String(reply.body.next_steps),
  });
  assert.match(String(reply.body.scope), /checks:read/);
  assert.match(String(reply.body.api_base), /^https:\/\//);
  assert.match(String(reply.body.next_steps), /open the email sent to jane@outlook\.com and claim the account/);
});

test("the sixth account in one hour is refused for everyone, with Retry-After and a way out", async () => {
  nowMs = DAY_START + 10 * HOUR + 20 * 60 * 1000;
  for (let i = 1; i <= 5; i++) assert.equal((await signup(`dev@site${i}.com`)).status, 201);
  const before = structuredClone([...db.data.get("system_counters")!].filter(([id]) => !id.includes("_signups_")));

  const refused = await signup("dev@site6.com");
  assert.equal(refused.status, 429);
  // 40 minutes are left of the hour.
  assert.deepEqual(refused.headers, { "Retry-After": "2400" });
  assert.deepEqual(Object.keys(refused.body).sort(), ["error", "error_description", "retry_after"]);
  assert.equal(refused.body.error, "temporarily_unavailable");
  assert.equal(refused.body.retry_after, 2400);
  const text = String(refused.body.error_description);
  assert.match(text, /this hour's limit for everyone\. Try again in 40 minutes\./);
  assert.match(text, /sign up at https:\/\/app\.exit1\.dev\/sign-up/);
  assert.match(text, /connect with OAuth: add the MCP server https:\/\/app\.exit1\.dev\/mcp\/v1/);

  // No account, no claim mail, and nothing is charged: not the inbox, not the
  // domain, not the caller's own network tries.
  assert.equal(accounts.length, 5);
  assert.equal(counterIds(`agent_signup_domain_${dk("site6.com")}`).length, 0);
  assert.deepEqual([...db.data.get("system_counters")!].filter(([id]) => !id.includes("_signups_")), before);

  // The owner hears once. A later refusal is read from the store again, and its wait is the one left then.
  assert.equal(ownerMails().length, 1);
  assert.match(String(ownerMails()[0].subject), /hit its ceiling/);
  db.reads.length = 0;
  nowMs += 10 * 60 * 1000;
  const again = await signup("dev@site8.com");
  assert.equal(again.status, 429);
  assert.equal(again.headers["Retry-After"], "1800");
  assert.equal(db.reads.length, 9);
  assert.equal(ownerMails().length, 1);

  // The next hour is open again.
  nowMs = DAY_START + 11 * HOUR;
  assert.equal((await signup("dev@site9.com")).status, 201);
});

test("a second refusal sends no second mail", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  assert.equal((await signup("dev@site7.com")).status, 429);
  assert.equal((await signup("dev@site8.com")).status, 429);
  assert.equal(accounts.length, 5);
  assert.equal(ownerMails().length, 1);
});

test("the thirteenth account in one day is refused until midnight UTC", async () => {
  for (let i = 1; i <= 12; i++) {
    if (i > 1 && i % 5 === 1) nextHour();
    assert.equal((await signup(`dev@site${i}.com`)).status, 201);
  }
  nextHour();
  nowMs += 30 * 60 * 1000; // 03:30
  const refused = await signup("dev@site13.com");
  assert.equal(refused.status, 429);
  assert.equal(refused.headers["Retry-After"], String(20.5 * 3600));
  assert.match(String(refused.body.error_description), /today's limit for everyone\. Try again in 21 hours\./);
  assert.equal(accounts.length, 12);
  // One mail for passing 10, one for the ceiling.
  assert.deepEqual(ownerMails().map((m) => String(m.subject).includes("ceiling")), [false, true]);

  nowMs = DAY_START + 24 * HOUR;
  assert.equal((await signup("dev@site14.com")).status, 201);
});

test("one network gets 3 tries an hour and 5 a day, whichever address in it asks", async () => {
  const from = (host: number) => `192.0.2.${host}`;
  for (let i = 1; i <= 3; i++) assert.equal((await signup(`dev@site${i}.com`, "Claude Code", from(i))).status, 201);
  const refused = await signup("dev@site4.com", "Claude Code", from(4));
  assert.equal(refused.status, 429);
  assert.equal(refused.headers["Retry-After"], "3600");
  assert.match(String(refused.body.error_description), /from this network in the last hour/);
  // A neighbour network is not held up.
  assert.equal((await signup("dev@site4.com", "Claude Code", "192.0.3.4")).status, 201);

  nextHour();
  for (let i = 5; i <= 6; i++) assert.equal((await signup(`dev@site${i}.com`, "Claude Code", from(i))).status, 201);
  nextHour();
  const dayFull = await signup("dev@site7.com", "Claude Code", from(7));
  assert.equal(dayFull.status, 429);
  assert.equal(dayFull.headers["Retry-After"], String(22 * 3600));
  assert.match(String(dayFull.body.error_description), /from this network today/);
  // No address is stored in a counter name.
  assert.equal(db.ids("system_counters").some((id) => id.includes("192.0")), false);
});

test("IPv6 callers are counted by their /64", async () => {
  for (let i = 1; i <= 3; i++) {
    assert.equal((await signup(`dev@site${i}.com`, "Claude Code", `2001:db8:1:2:${i}::${i}`)).status, 201);
  }
  assert.equal((await signup("dev@site4.com", "Claude Code", "2001:db8:1:2:ffff::1")).status, 429);
  assert.equal((await signup("dev@site4.com", "Claude Code", "2001:db8:1:3::1")).status, 201);
});

test("when the counters can't be reached the signup is refused with a 503 and makes no account", async () => {
  const runTransaction = init.firestore.runTransaction;
  let tries = 0;
  Object.assign(init.firestore, { runTransaction: async () => { tries++; throw new Error("deadline exceeded"); } });
  let reply: Reply;
  const started = Date.now();
  try {
    reply = await signup("jane@outlook.com");
  } finally {
    Object.assign(init.firestore, { runTransaction });
  }
  assert.equal(reply.status, 503);
  assert.deepEqual(reply.headers, { "Retry-After": "60" });
  assert.equal(reply.body.error, "temporarily_unavailable");
  assert.match(String(reply.body.error_description), /https:\/\/app\.exit1\.dev\/sign-up/);
  assert.deepEqual(accounts, []);
  assert.match(JSON.stringify(errorLogs), /limit counters unavailable/);
  // Four tries, no more, with a wait between them (at least 20, 40 and 60 ms).
  assert.equal(tries, 4);
  assert.ok(Date.now() - started >= 110, `only ${Date.now() - started} ms`);
  // And it works again once the store does.
  assert.equal((await signup("jane@outlook.com")).status, 201);
});

// ── After the review of 2026-12-30 ──

const countOf = (id: string) => db.peek("system_counters", id)?.count;
const hourId = () => `agent_signup_signups_${new Date(nowMs).toISOString().slice(0, 13)}`;
const dayId = () => `agent_signup_signups_${today()}`;

/** The counters of one kind, summed: "net", "signups", "repeats", "lookups", "mailbox", "domain", "tagged". */
function countedBy(kind: string): number {
  return counterIds(`agent_signup_${kind}_`).reduce((sum, id) => sum + Number(countOf(id)), 0);
}

test("an account Clerk fails to make spends no place: five failures, then a signup goes through", async () => {
  createUserError = Object.assign(new Error("clerk is down"), { status: 500 });
  // All five on one domain (5 a day) and in one hour (5 for everyone): the places a failure would use up.
  for (let i = 1; i <= 5; i++) {
    const reply = await signup(`dev${i}@site.com`);
    assert.equal(reply.status, 503);
    assert.deepEqual(reply.headers, { "Retry-After": "60" });
    assert.equal(reply.body.error, "temporarily_unavailable");
  }
  assert.deepEqual(accounts, []);
  assert.equal(mails.length, 0);
  // The places are back, and so are the callers' tries: Clerk failed, not they. The lookups happened.
  for (const kind of ["signups", "repeats", "mailbox", "domain", "net"]) assert.equal(countedBy(kind), 0, kind);
  assert.equal(countedBy("lookups"), 5);

  createUserError = null;
  const ok = await signup("dev6@site.com");
  assert.equal(ok.status, 201);
  assert.equal(countOf(hourId()), 1);
  assert.equal(countOf(dayId()), 1);
  assert.equal(countOf(`agent_signup_domain_${dk("site.com")}_${today()}`), 1);
});

test("a try that Clerk refuses is still a try: the fourth from one network in an hour is turned away", async () => {
  createUserError = Object.assign(new Error("invalid"), { status: 422, errors: [{ code: "form_param_format_invalid" }] });
  for (let i = 1; i <= 3; i++) {
    assert.equal((await signup(`odd${i}@site${i}.com`, "Claude Code", `2001:db8:7:7::${i}`)).status, 400);
  }
  const fourth = await signup("odd4@site4.com", "Claude Code", "2001:db8:7:7::4");
  assert.equal(fourth.status, 429);
  assert.match(String(fourth.body.error_description), /from this network in the last hour/);
  assert.equal(countedBy("lookups"), 3);
  assert.equal(countedBy("signups"), 0);
});

test("a give-back that fails once is tried again", async () => {
  const runTransaction = init.firestore.runTransaction;
  let calls = 0;
  Object.assign(init.firestore, {
    runTransaction: async (fn: never) => {
      // The first transaction of a signup counts it, the second counts Clerk's failure, the third is the give-back.
      if (++calls === 3) throw new Error("aborted");
      return (runTransaction as (fn: never) => Promise<unknown>).call(init.firestore, fn);
    },
  });
  createUserError = Object.assign(new Error("clerk is down"), { status: 500 });
  try {
    assert.equal((await signup("jane@site.com")).status, 503);
  } finally {
    Object.assign(init.firestore, { runTransaction });
  }
  assert.equal(calls, 4);
  assert.equal(countOf(hourId()), 0);
  assert.equal(countOf(dayId()), 0);
});

test("giving back never takes a counter below zero, and leaves a missing one missing", async () => {
  db.put("system_counters", "c_two", { count: 2 });
  db.put("system_counters", "c_zero", { count: 0 });
  const ids = ["c_two", "c_zero", "c_missing"];
  for (let i = 0; i < 3; i++) await countersRepo.giveBackSystemCounters(ids, nowMs);
  assert.equal(countOf("c_two"), 0);
  assert.equal(countOf("c_zero"), 0);
  assert.equal(db.peek("system_counters", "c_missing"), undefined);
});

test("a place held by a signup in flight is not remembered once that signup fails", async () => {
  // Five signups are counted and wait on Clerk, which then fails them all.
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const getClerkClient = init.getClerkClient;
  const clerk = getClerkClient("prod") as unknown as { users: Record<string, unknown> };
  const createUser = async () => {
    await gate;
    throw Object.assign(new Error("clerk is down"), { status: 500 });
  };
  Object.assign(init, { getClerkClient: () => ({ ...clerk, users: { ...clerk.users, createUser } }) });
  let bystander: Reply;
  let inFlight: Reply[];
  try {
    const pending = Promise.all([1, 2, 3, 4, 5].map((i) => signup(`dev@site${i}.com`)));
    while (Number(countOf(hourId()) ?? 0) < 5) await new Promise((resolve) => setTimeout(resolve, 5));
    nowMs += 20 * 60 * 1000;
    // While they hold the hour's places a bystander is refused, with the wait to the end of the hour.
    bystander = await signup("jane@company.com");
    release();
    inFlight = await pending;
  } finally {
    Object.assign(init, { getClerkClient });
  }
  assert.equal(bystander.status, 429);
  assert.equal(bystander.headers["Retry-After"], "2400");
  assert.deepEqual(inFlight.map((r) => r.status), [503, 503, 503, 503, 503]);
  assert.equal(countOf(hourId()), 0);
  // Nothing remembers the refusal: the places are back, and so is the bystander.
  assert.equal((await signup("jane@company.com")).status, 201);
});

test("with the mail provider down, refusals neither wait nor write: one try, the next after 5 minutes", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  let sends = 0;
  const send = emailSend.sendTransactionalEmail;
  Object.assign(emailSend, {
    sendTransactionalEmail: async (mail: Mail) => {
      if (mail.category === "internal") sends++;
      return send(mail);
    },
  });
  try {
    ownerMailFails = true;
    assert.equal((await signup("dev@site6.com")).status, 429);
    assert.equal(sends, 1);
    const stored = structuredClone([...db.data.get("system_counters")!]);
    db.reads.length = 0;
    for (let i = 0; i < 20; i++) assert.equal((await signup(`flood${i}@other${i}.com`)).status, 429);
    // Nothing but the look at the 9 counters: no claim, no send, no write.
    assert.equal(sends, 1);
    assert.equal(db.reads.length, 180);
    assert.deepEqual([...db.data.get("system_counters")!], stored);

    // Five minutes later the claim has run out: one more try, which fails again.
    nowMs += 5 * 60 * 1000;
    assert.equal((await signup("dev@site7.com")).status, 429);
    assert.equal(sends, 2);
    assert.equal(ownerMails().length, 0);

    // The provider is back. Nothing until the claim runs out, then one mail, then no more that day.
    ownerMailFails = false;
    assert.equal((await signup("dev@site8.com")).status, 429);
    assert.equal(sends, 2);
    nowMs += 5 * 60 * 1000;
    assert.equal((await signup("dev@site9.com")).status, 429);
    assert.equal(ownerMails().length, 1);
    nextHour();
    for (let i = 10; i <= 14; i++) await signup(`dev@site${i}.com`);
    assert.equal((await signup("dev@site15.com")).status, 429);
    assert.equal(sends, 3);
    assert.equal(ownerMails().length, 1);
  } finally {
    Object.assign(emailSend, { sendTransactionalEmail: send });
  }
});

test("an agent that obeys our 503 while Clerk is down keeps its tries", async () => {
  createUserError = Object.assign(new Error("clerk is down"), { status: 502 });
  const from = "192.0.2.77";
  // Five tries a minute apart: over the 3 an hour for one network.
  for (let i = 1; i <= 5; i++) {
    const reply = await signup("jane+work@company.com", "Claude Code", from);
    assert.equal(reply.status, 503, `try ${i}`);
    assert.equal(reply.headers["Retry-After"], "60");
    nowMs += 60 * 1000;
  }
  assert.equal(countedBy("net"), 0);
  assert.equal(countedBy("tagged"), 0);
  assert.equal(countedBy("lookups"), 5);
  assert.equal(countedBy("upfail"), 5);
  createUserError = null;
  assert.equal((await signup("jane+work@company.com", "Claude Code", from)).status, 201);
  assert.equal(countedBy("net"), 2);
});

test("one network can't use up the day's lookups while Clerk is down: 5 tries back an hour, then they count", async () => {
  createUserError = new Error("socket hang up"); // no status at all: a timeout or a network error
  const statuses: number[] = [];
  let last: Reply = { status: 0, body: {}, headers: {} };
  // It ignores Retry-After and tries every 10 seconds from hosts of one /24.
  for (let i = 1; i <= 12; i++) {
    last = await signup(`dev${i}@site${i}.com`, "Claude Code", `192.0.2.${i}`);
    statuses.push(last.status);
    nowMs += 10 * 1000;
  }
  // Five forgiven, three counted (the network's 3 an hour), then the stored limit answers.
  assert.deepEqual(statuses, [503, 503, 503, 503, 503, 503, 503, 503, 429, 429, 429, 429]);
  assert.match(String(last.body.error_description), /from this network in the last hour/);
  assert.equal(last.headers["Retry-After"], String(3600 - 110));
  assert.equal(countedBy("upfail"), 5);
  assert.equal(countedBy("lookups"), 8);
  assert.equal(countedBy("signups"), 0);
  // A bystander is not touched by any of it.
  createUserError = null;
  assert.equal((await signup("jane@company.com")).status, 201);
});

test("Clerk refusing us (401, 403, 404, 429) is a 503 that keeps the caller's tries and logs an error", async () => {
  for (const [i, status] of [401, 403, 404, 429].entries()) {
    errorLogs.length = 0;
    createUserError = Object.assign(new Error("no"), { status });
    const reply = await signup(`dev${i}@site${i}.com`);
    assert.equal(reply.status, 503, String(status));
    assert.equal(reply.headers["Retry-After"], "60");
    assert.match(JSON.stringify(errorLogs), /Clerk refused our request, check the key and the quota/);
  }
  // Each of the four networks keeps its try. No place is held, and nothing is forgiven.
  assert.equal(countedBy("net"), 8);
  assert.equal(countedBy("upfail"), 0);
  for (const kind of ["signups", "repeats", "mailbox", "domain"]) assert.equal(countedBy(kind), 0, kind);
});

test("the loser of two signups for one address has made a try: its network count stays", async () => {
  createUserError = Object.assign(new Error("taken"), { status: 422, errors: [{ code: "form_identifier_exists" }] });
  assert.equal((await signup("jane+x@site.com")).status, 409);
  assert.equal(countedBy("net"), 2);
  assert.equal(countedBy("tagged"), 1);
  assert.equal(countedBy("lookups"), 1);
  assert.equal(countedBy("upfail"), 0);
  for (const kind of ["signups", "repeats", "mailbox", "domain"]) assert.equal(countedBy(kind), 0, kind);
});

test("a failed account takes exactly its own places back, not those of the account beside it", async () => {
  assert.equal((await signup("ann@site.com")).status, 201);
  assert.equal((await signup("bob@site.com")).status, 201);
  createUserError = Object.assign(new Error("clerk is down"), { status: 500 });
  assert.equal((await signup("cat@site.com")).status, 503);
  // Two accounts stand: one first of its domain, one repeat.
  assert.equal(countOf(hourId()), 2);
  assert.equal(countOf(dayId()), 2);
  assert.equal(countOf(`agent_signup_domain_${dk("site.com")}_${today()}`), 2);
  assert.equal(countedBy("repeats"), 2);
  assert.equal(countedBy("mailbox"), 2);
  assert.equal(countedBy("net"), 4);
});

test("an address Clerk won't take is a 400, and the loser of two signups for one address a 409", async () => {
  createUserError = Object.assign(new Error("invalid"), { status: 422, errors: [{ code: "form_param_format_invalid" }] });
  const invalid = await signup("odd@site.com");
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, "invalid_request");
  createUserError = Object.assign(new Error("taken"), { status: 422, errors: [{ code: "form_identifier_exists" }] });
  const lost = await signup("jane@site.com");
  assert.equal(lost.status, 409);
  assert.equal(lost.body.error, "account_exists");
  assert.equal(countOf(hourId()), 0);
});

test("a signup that fails after the Clerk user was made gives its places back too", async () => {
  await assert.rejects(
    handleAgentSignup(
      { body: { email: "jane@site.com" }, headers: { "x-forwarded-for": newNetworkIp() } },
      { status: () => ({ json: () => undefined }), set: () => undefined },
      async () => { throw new Error("token store down"); },
      () => nowMs
    ),
    /token store down/
  );
  assert.equal(countOf(hourId()), 0);
  assert.equal(countOf(dayId()), 0);
});

test("an address that has an account costs the caller a try and a lookup, and no place", async () => {
  accounts.push("jane@site.com");
  const reply = await signup("jane@site.com");
  assert.equal(reply.status, 409);
  assert.equal(reply.body.error, "account_exists");
  const ids = db.ids("system_counters");
  assert.equal(ids.length, 3);
  assert.deepEqual(ids.map((id) => id.replace(/_[0-9a-f]{24}_/, "_").replace(/_2027.*/, "")).sort(), [
    "agent_signup_lookups",
    "agent_signup_net",
    "agent_signup_net",
  ]);
});

test("the domain that counts is the registrable one, and a trailing dot changes nothing", async () => {
  // A wildcard mail record gives a script a new host every time. It is still one domain.
  for (let i = 0; i < 5; i++) {
    if (i === 4) nextHour();
    assert.equal((await signup(`a@s${i}.evil.io`)).status, 201);
  }
  nextHour();
  const refused = await signup("a@s5.evil.io");
  assert.equal(refused.status, 429);
  assert.match(String(refused.body.error_description), /this email domain/);
  assert.equal(countOf(`agent_signup_domain_${dk("evil.io")}_${today()}`), 5);

  // A suffix of two parts: these are two companies, not one.
  assert.equal((await signup("a@one.co.uk")).status, 201);
  assert.equal((await signup("a@two.co.uk")).status, 201);
  assert.equal(countOf(`agent_signup_domain_${dk("one.co.uk")}_${today()}`), 1);

  // The dot is dropped before the account is made, so the second try finds the first.
  nextHour();
  const dotted = await signup("Jane@Outlook.com.");
  assert.equal(dotted.status, 201);
  assert.equal((dotted.body.account as { email: string }).email, "jane@outlook.com");
  assert.equal(accounts.at(-1), "jane@outlook.com");
  assert.equal((await signup("jane@outlook.com")).status, 409);
  assert.equal(countOf(`agent_signup_domain_${dk("outlook.com")}_${today()}`), 1);
});

test("tagged addresses at googlemail.com and gmail.com, or on two hosts of one domain, share the 3 places", async () => {
  assert.equal((await signup("ann+x@gmail.com")).status, 201);
  assert.equal((await signup("bob+x@googlemail.com")).status, 201);
  assert.equal((await signup("cat+x@gmail.com")).status, 201);
  const refused = await signup("dan+x@googlemail.com");
  assert.equal(refused.status, 429);
  assert.match(String(refused.body.error_description), /without the \+tag/);
  assert.equal(countOf(`agent_signup_tagged_${dk("gmail.com")}_${today()}`), 3);

  nextHour();
  for (const host of ["a", "b", "c"]) assert.equal((await signup(`x+t@${host}.site.com`)).status, 201);
  assert.equal((await signup("x+t@d.site.com")).status, 429);
});

test("Retry-After is the real wait when the hour and the day are both full", async () => {
  nowMs = DAY_START + 5 * HOUR + 50 * 60 * 1000;
  db.put("system_counters", hourId(), { count: 5 });
  db.put("system_counters", dayId(), { count: 12 });
  const refused = await signup("dev@site.com");
  assert.equal(refused.status, 429);
  // Ten minutes would open the hour, and the day would still say no.
  assert.equal(refused.headers["Retry-After"], String(18 * 3600 + 600));
  assert.match(String(refused.body.error_description), /today's limit for everyone\. Try again in 19 hours\./);
});

test("a caller turned away by the ceiling keeps its own network tries", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  // The same agent, obeying nothing.
  for (let i = 1; i <= 4; i++) {
    const refused = await signup("jane@company.com", "Claude Code", `192.0.2.${i}`);
    assert.equal(refused.status, 429);
    assert.match(String(refused.body.error_description), /this hour's limit for everyone/);
  }
  assert.equal(counterIds("agent_signup_net_").length, 10);
  nextHour();
  assert.equal((await signup("jane@company.com", "Claude Code", "192.0.2.9")).status, 201);
});

test("domains that already signed up today can't take the last 2 places of the hour", async () => {
  // A script on one mail provider: the first account and 3 more.
  for (let i = 1; i <= 4; i++) assert.equal((await signup(`box${i}@gmail.com`)).status, 201);
  // Its first account on a second provider is new for the day, so it fits.
  assert.equal((await signup("box1@outlook.com")).status, 201);
  nextHour();
  // 3 repeats fit this hour, on either provider. The fourth does not.
  assert.equal((await signup("box5@gmail.com")).status, 201);
  assert.equal((await signup("box2@outlook.com")).status, 201);
  assert.equal((await signup("box3@outlook.com")).status, 201);
  const repeat = await signup("box4@outlook.com");
  assert.equal(repeat.status, 429);
  assert.equal(repeat.headers["Retry-After"], "3600");
  assert.match(String(repeat.body.error_description), /already signed up today are at this hour's limit\. An address on another domain is not held up/);
  // The places it could not take are there for a real signup on its own domain.
  assert.equal((await signup("cto@startup.io")).status, 201);
  assert.equal((await signup("dev@agency.com")).status, 201);
  assert.equal(countOf(hourId()), 5);
});

test("domains that already signed up today can't take the last 4 places of the day", async () => {
  // 8 repeats have been made today, on domains that each have an account.
  db.put("system_counters", `agent_signup_repeats_${today()}`, { count: 8 });
  db.put("system_counters", dayId(), { count: 8 });
  db.put("system_counters", `agent_signup_domain_${dk("gmail.com")}_${today()}`, { count: 1 });
  const repeat = await signup("box9@gmail.com");
  assert.equal(repeat.status, 429);
  assert.equal(repeat.headers["Retry-After"], String(24 * 3600));
  assert.match(String(repeat.body.error_description), /already signed up today are at today's limit/);
  // The owner hears about it: it is the route's ceiling for that kind of signup.
  assert.equal(ownerMails().length, 1);

  for (let i = 1; i <= 4; i++) assert.equal((await signup(`dev@company${i}.com`)).status, 201);
  nextHour();
  const full = await signup("dev@company5.com");
  assert.equal(full.status, 429);
  assert.match(String(full.body.error_description), /today's limit for everyone/);
});

test("refusals arriving together send one owner mail", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  const replies = await Promise.all([6, 7, 8, 9].map((i) => signup(`dev@site${i}.com`)));
  assert.deepEqual(replies.map((r) => r.status), [429, 429, 429, 429]);
  assert.equal(ownerMails().length, 1);
});

test("an owner mail that never finishes holds the answer for about 2 seconds, not longer", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  ownerMailHangs = true;
  const started = Date.now();
  const refused = await signup("dev@site6.com");
  const waited = Date.now() - started;
  assert.equal(refused.status, 429);
  assert.equal(refused.headers["Retry-After"], "3600");
  assert.ok(waited >= 1500 && waited < 4000, `waited ${waited} ms`);
});

test("20 signups at once: 5 accounts, and the other 15 hear the ceiling, not an error", async () => {
  const replies = await Promise.all(Array.from({ length: 20 }, (_, i) => signup(`dev@site${i}.com`)));
  const statuses = replies.map((r) => r.status);
  assert.equal(statuses.filter((status) => status === 201).length, 5);
  assert.equal(statuses.filter((status) => status === 429).length, 15);
  for (const reply of replies.filter((r) => r.status === 429)) {
    assert.match(String(reply.body.error_description), /this hour's limit for everyone/);
    assert.equal(reply.headers["Retry-After"], "3600");
  }
  assert.equal(accounts.length, 5);
  assert.equal(countOf(hourId()), 5);
  assert.equal(countOf(dayId()), 5);
  assert.equal(ownerMails().length, 1);
});

test("every counter is written with the expiry the TTL policy removes it by", async () => {
  await signup("jane+x@site.com");
  const ids = db.ids("system_counters");
  assert.equal(ids.length, 8);
  for (const id of ids) {
    const expiresAt = db.peek("system_counters", id)?.expiresAt as Date;
    assert.ok(expiresAt instanceof Date, id);
    assert.equal(expiresAt.getTime(), nowMs + 3 * 24 * HOUR, id);
  }
});

// ── What a flood costs ──

test("one network in a loop on a refusal is answered from memory for 15 seconds at a time, the wait counting down", async () => {
  // Its inbox has its 2 accounts. Then it keeps trying from one address.
  const from = "192.0.2.50";
  nowMs = DAY_START + 10 * HOUR;
  assert.equal((await signup("jane@company.com", "Claude Code", from)).status, 201);
  assert.equal((await signup("jane+a@company.com", "Claude Code", from)).status, 201);

  db.reads.length = 0;
  const first = await signup("jane+b@company.com", "Claude Code", from);
  assert.equal(first.status, 429);
  assert.equal(first.headers["Retry-After"], String(14 * 3600));
  assert.equal(db.reads.length, 10);

  db.reads.length = 0;
  for (let second = 1; second <= 14; second++) {
    nowMs += 1000;
    // Any host of the network, any tag on that inbox: the same answer, one second less each time.
    const again = await signup(`jane+t${second}@company.com`, "Claude Code", `192.0.2.${50 + second}`);
    assert.equal(again.status, 429);
    assert.equal(again.headers["Retry-After"], String(14 * 3600 - second));
    assert.equal(again.body.retry_after, 14 * 3600 - second);
    assert.match(String(again.body.error_description), /This mailbox already had 2 agent signups today/);
  }
  assert.deepEqual(db.reads, []);

  // Another inbox was never held by that answer. This one is free, so it goes through.
  nowMs += 1000;
  assert.equal((await signup("john@company.com", "Claude Code", from)).status, 201);
  // And the stored network limit (3 tries an hour) is what stops the next one.
  const fourth = await signup("mary@company.com", "Claude Code", from);
  assert.equal(fourth.status, 429);
  assert.match(String(fourth.body.error_description), /from this network in the last hour/);
});

test("a remembered refusal holds nobody on another network, and its own network 15 seconds at most", async () => {
  // Five signups hold the hour's places and wait on Clerk, which then fails them all.
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const getClerkClient = init.getClerkClient;
  const clerk = getClerkClient("prod") as unknown as { users: Record<string, unknown> };
  const createUser = async () => {
    await gate;
    throw Object.assign(new Error("clerk is down"), { status: 500 });
  };
  Object.assign(init, { getClerkClient: () => ({ ...clerk, users: { ...clerk.users, createUser } }) });
  const unlucky = "192.0.2.60";
  let refused: Reply;
  try {
    const pending = Promise.all([1, 2, 3, 4, 5].map((i) => signup(`dev@site${i}.com`)));
    while (Number(countOf(hourId()) ?? 0) < 5) await new Promise((resolve) => setTimeout(resolve, 5));
    refused = await signup("jane@company.com", "Claude Code", unlucky);
    release();
    await pending;
  } finally {
    Object.assign(init, { getClerkClient });
  }
  assert.equal(refused.status, 429);
  assert.equal(refused.headers["Retry-After"], "3600");
  assert.equal(countOf(hourId()), 0);

  // The places are back. Another network is let in at once.
  nowMs += 5000;
  assert.equal((await signup("john@other.com")).status, 201);
  // The refused network hears its old answer for the rest of the 15 seconds, never a longer wait.
  db.reads.length = 0;
  const still = await signup("jane@company.com", "Claude Code", unlucky);
  assert.equal(still.status, 429);
  assert.equal(still.headers["Retry-After"], "3595");
  assert.deepEqual(db.reads, []);
  // Then it is let in.
  nowMs += 10000;
  assert.equal((await signup("jane@company.com", "Claude Code", unlucky)).status, 201);
});

test("a remembered refusal is for the address it was given to: the way out our text names works at once", async () => {
  const from = "203.0.113.9";
  // The tag limit for gmail.com is full.
  for (const name of ["ann", "bob", "cat"]) await signup(`${name}+x@gmail.com`);
  nextHour();
  const tagged = await signup("jane+work@gmail.com", "Claude Code", from);
  assert.equal(tagged.status, 429);
  assert.match(String(tagged.body.error_description), /Use the address without the \+tag/);
  // Three seconds later the agent does what it was told, from the same address.
  nowMs += 3000;
  db.reads.length = 0;
  const plain = await signup("jane@gmail.com", "Claude Code", from);
  assert.equal(plain.status, 201);
  assert.ok(db.reads.length > 0);
  // The tagged one is still answered from memory, with the wait counted down.
  db.reads.length = 0;
  const again = await signup("jane+other@gmail.com", "Claude Code", from);
  assert.equal(again.status, 429);
  assert.equal(again.headers["Retry-After"], String(23 * 3600 - 3));
  assert.deepEqual(db.reads, []);
});

test("a full inbox or a full repeat share is not answered to another person on the same network", async () => {
  // An inbox with its 2 accounts, refused a third from 203.0.113.9.
  await signup("jane@company.com");
  await signup("jane+a@company.com");
  nextHour();
  assert.equal((await signup("jane+b@company.com", "Claude Code", "203.0.113.9")).status, 429);
  // Another host of the /24, another person, another domain: the store decides, and says yes.
  nowMs += 14999;
  assert.equal((await signup("sam@agency.com", "Claude Code", "203.0.113.200")).status, 201);

  // The hour's share for repeat domains is full (3): gmail.com had its first account and 3 more.
  nextHour();
  for (let i = 1; i <= 4; i++) await signup(`box${i}@gmail.com`);
  const repeat = await signup("box5@gmail.com", "Claude Code", "203.0.113.9");
  assert.equal(repeat.status, 429);
  assert.match(String(repeat.body.error_description), /An address on another domain is not held up/);
  nowMs += 3000;
  // Another Gmail address from that network: the same answer, from memory.
  db.reads.length = 0;
  assert.equal((await signup("box6@gmail.com", "Claude Code", "203.0.113.10")).status, 429);
  assert.deepEqual(db.reads, []);
  // An address on a domain that is new today, as the text says: let in.
  assert.equal((await signup("cto@startup.io", "Claude Code", "203.0.113.9")).status, 201);
});

test("a remembered refusal never outlives the window it came from", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  const from = "192.0.2.61";
  nowMs = DAY_START + HOUR - 5000;
  const refused = await signup("jane@company.com", "Claude Code", from);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers["Retry-After"], "5");
  // Five seconds later the hour is over, though the 15 seconds are not.
  nowMs += 5000;
  assert.equal((await signup("jane@company.com", "Claude Code", from)).status, 201);
});

test("the memory holds 10,000 networks: the oldest goes first, and it only costs that one a look at the store", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  const warn = logger.warn;
  Object.assign(logger, { warn: () => undefined });
  const net = (n: number) => `11.${Math.floor(n / 256)}.${n % 256}.1`;
  try {
    // Two networks in turn are both remembered (a memory of one would forget each in turn).
    await signup("a@other.com", "Claude Code", net(0));
    await signup("a@other.com", "Claude Code", net(1));
    db.reads.length = 0;
    for (const n of [0, 1, 0, 1]) assert.equal((await signup("a@other.com", "Claude Code", net(n))).status, 429);
    assert.deepEqual(db.reads, []);
    assert.equal(rememberedAgentSignupRefusalsForTests(), 2);

    for (let n = 2; n < 10_050; n++) await signup("a@other.com", "Claude Code", net(n));
    assert.equal(rememberedAgentSignupRefusalsForTests(), 10_000);
    // The newest is held. The oldest was let go and reads the store again, with the same answer.
    db.reads.length = 0;
    assert.equal((await signup("a@other.com", "Claude Code", net(10_049))).status, 429);
    assert.deepEqual(db.reads, []);
    assert.equal((await signup("a@other.com", "Claude Code", net(0))).status, 429);
    assert.equal(db.reads.length, 9);
    assert.equal(rememberedAgentSignupRefusalsForTests(), 10_000);
  } finally {
    Object.assign(logger, { warn });
  }
});

test("lookups used up for the day are answered from memory for every caller until midnight", async () => {
  db.put("system_counters", `agent_signup_lookups_${today()}`, { count: 1000 });
  nowMs += 6 * HOUR;
  db.reads.length = 0;
  const first = await signup("dev@site1.com");
  assert.equal(first.status, 429);
  assert.equal(first.headers["Retry-After"], String(18 * 3600));
  assert.equal(db.reads.length, 9);

  db.reads.length = 0;
  for (let i = 0; i < 50; i++) assert.equal((await signup(`flood${i}@site${i}.com`)).status, 429);
  assert.deepEqual(db.reads, []);

  nowMs = DAY_START + 24 * HOUR;
  assert.equal((await signup("dev@site2.com")).status, 201);
});

test("a full ceiling is never answered from memory: each refusal is one look at the store", async () => {
  for (let i = 1; i <= 5; i++) await signup(`dev@site${i}.com`);
  db.reads.length = 0;
  for (let i = 0; i < 10; i++) assert.equal((await signup(`flood${i}@other${i}.com`)).status, 429);
  // 9 each, and 1 more for the first, which claims the owner mail.
  assert.equal(db.reads.length, 91);
});

test("a bad body costs nothing, however many arrive", async () => {
  for (let i = 0; i < 50; i++) assert.equal((await signup("not-an-email", "Claude Code", "192.0.2.1")).status, 400);
  assert.deepEqual(db.reads, []);
  assert.deepEqual(db.ids("system_counters"), []);
});
