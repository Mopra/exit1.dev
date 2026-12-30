// Jobs that switch something off, or store a tier, must not do it on a tier
// that Clerk did not confirm.
//
// Nothing here may reach the network. Every fetch but Clerk's is refused by
// the fake Clerk. WHOIS opens a socket of its own, so it is replaced below,
// and a socket that is opened anyway throws. Only "not a domain" is meant to
// reach a lookup, and it fails there as it does for real.

import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { FakeFirestore } from "./fake-firestore";
import { clerk, FREE, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/** Every attempt to leave the process. Each test must end with none. */
const strayNetwork: string[] = [];
/** The domains that reached the WHOIS lookup. */
const whoisLookups: string[] = [];
const NOT_A_DOMAIN = "not a domain";
Object.assign(net.Socket.prototype, {
  connect(...args: unknown[]) {
    strayNetwork.push(`socket ${JSON.stringify(args[0])}`);
    throw new Error("no network in tests: a socket was opened");
  },
});

/* eslint-disable @typescript-eslint/no-require-imports */
Object.assign(require("../whois-client") as typeof import("../whois-client"), {
  queryWhois: async (domain: string) => {
    whoisLookups.push(domain);
    if (domain !== NOT_A_DOMAIN) strayNetwork.push(`whois ${domain}`);
    // What the real lookup ends in: IANA knows no WHOIS server for this "TLD".
    throw new Error(`No WHOIS server found for TLD: .${domain}`);
  },
});
const { firestore, fetchTierFromClerkStrict } = require("../init") as typeof import("../init");
const { LOOKUP_COOLDOWN_MS } = require("../lookup-cooldown") as typeof import("../lookup-cooldown");
const { ownerSlaEntitlement } = require("../sla-email") as typeof import("../sla-email");
const { runDomainExpiryCheck } = require("../domain-intelligence") as typeof import("../domain-intelligence");
const { recomputeAllTiers } = require("../recompute-tiers") as typeof import("../recompute-tiers");
const { runCustomDomainReconcile } = require("../custom-domains") as typeof import("../custom-domains");
const { newDomainDoc } = require("../custom-domain-policy") as typeof import("../custom-domain-policy");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);
const STALE = Date.now() - 24 * 60 * 60 * 1000;

const HOUR = 60 * 60 * 1000;

let n = 0;
let USER = "";
beforeEach(async () => {
  db.reset();
  resetClerk();
  // One good answer ends whatever outage the test before simulated. Without
  // it the lookups below never reach Clerk, and pass whatever the code does.
  const now = Date.now;
  Date.now = () => now() + LOOKUP_COOLDOWN_MS + 1;
  await fetchTierFromClerkStrict("user_warmup");
  Date.now = now;
  resetClerk();
  strayNetwork.length = 0;
  whoisLookups.length = 0;
  USER = `user_d${++n}`; // a failed lookup is remembered per user for a while
});
afterEach(() => {
  assert.deepEqual(strayNetwork, [], "the test reached for the network");
});

// ── Domain monitoring ───────────────────────────────────────────────────────

const domainCheck = () => db.peek("checks", "c1")!;
const runDomains = async (userDoc: Record<string, unknown> | null) => {
  if (userDoc) db.put("users", USER, userDoc);
  // The fake matches on literal field names. When the lookup is reached it fails in the
  // WHOIS stub above (RDAP has no server for it and falls back), with no network involved.
  db.put("checks", "c1", {
    userId: USER, "domainExpiry.enabled": true, "domainExpiry.nextCheckAt": 1,
    domainExpiry: { enabled: true, domain: NOT_A_DOMAIN, nextCheckAt: 1 },
  });
  await runDomainExpiryCheck();
};

/** Still on, and moved back in the queue so it does not keep others out of the run. */
const assertOnAndPutBack = () => {
  assert.equal(domainCheck()["domainExpiry.enabled"], true);
  const next = Number(domainCheck()["domainExpiry.nextCheckAt"]);
  assert.ok(next > Date.now() + 5 * HOUR && next <= Date.now() + 6 * HOUR, `next look in about 6 hours, got ${next}`);
  assert.equal(domainCheck().planCut, undefined);
};

test("Clerk confirms Free: switched off, with a record so the plan can bring it back", async () => {
  await runDomains({ tier: "nano", tierUpdatedAt: STALE });
  assert.equal(domainCheck()["domainExpiry.enabled"], false);
  assert.deepEqual(domainCheck().planCut, { domainIntel: true });
});

const STAYS_ON: Array<[string, Record<string, unknown>, Partial<typeof clerk>]> = [
  ["on hold, stored as Free", { tier: "free", tierUpdatedAt: Date.now(), planHoldUntil: Date.now() + 24 * 60 * 60 * 1000 }, {}],
  ["on hold, Clerk says Free", { tier: "free", tierUpdatedAt: STALE, planHoldUntil: Date.now() + 24 * 60 * 60 * 1000 }, {}],
  ["Clerk lists nothing that runs", { tier: "free", tierUpdatedAt: STALE }, { items: [] }],
  ["Clerk has no subscription", { tier: "free", tierUpdatedAt: STALE }, { billing: "not_found" }],
  ["a Free stored from an answer that was not settled", { tier: "free", tierUpdatedAt: Date.now(), tierUnsettled: true }, {}],
];
for (const [name, userDoc, answer] of STAYS_ON) {
  test(`${name}: domain monitoring stays on, and waits 6 hours for its next look`, async () => {
    Object.assign(clerk, answer);
    await runDomains(userDoc);
    assertOnAndPutBack();
  });
}

test("outage, no tier on record: domain monitoring stays on, and waits 6 hours", async () => {
  clerk.users = "error";
  await runDomains(null);
  assertOnAndPutBack();
});

test("outage, last known tier is an old Free: stays on, and waits 6 hours", async () => {
  clerk.users = "error";
  await runDomains({ tier: "free", tierUpdatedAt: STALE });
  assertOnAndPutBack();
});

test("outage, last known tier is Pro: the domain is checked as usual", async () => {
  clerk.users = "error";
  await runDomains({ tier: "pro", tierUpdatedAt: STALE });
  assert.equal(domainCheck()["domainExpiry.enabled"], true);
  assert.notEqual(domainCheck()["domainExpiry.nextCheckAt"], 1);
  assert.deepEqual(whoisLookups, [NOT_A_DOMAIN], "the lookup was reached, and answered here");
});

// ── Custom status domains ───────────────────────────────────────────────────

const HOST = "status.example.com";
const DAY = 24 * 60 * 60 * 1000;
/** The daily sweep, which runs in the 03:00 UTC hour. Answers with the domain's status afterwards. */
const sweepDomains = async (userDoc: Record<string, unknown>) => {
  const at = new Date();
  at.setUTCHours(3, 35, 0, 0);
  db.put("users", USER, userDoc);
  db.put("status_pages", "page1", { userId: USER, customDomain: { hostname: HOST, status: "active" } });
  db.put("custom_domains", HOST, {
    ...newDomainDoc({ hostname: HOST, accountId: USER, statusPageId: "page1", now: at.getTime() - DAY }),
    status: "active", ownershipVerifiedAt: at.getTime() - DAY,
  });
  const stats = await runCustomDomainReconcile(at.getTime());
  assert.equal(stats.daily, true);
  return db.peek("custom_domains", HOST)?.status;
};

test("custom domain: a confirmed Free takes it down", async () => {
  assert.equal(await sweepDomains({ tier: "free", tierUpdatedAt: Date.now() }), "disabled");
});

test("custom domain: an account on hold keeps it", async () => {
  assert.equal(await sweepDomains({ tier: "free", tierUpdatedAt: Date.now(), planHoldUntil: Date.now() + DAY }), "active");
});

test("custom domain: a Free from an answer that was not settled keeps it", async () => {
  clerk.items = [];
  assert.equal(await sweepDomains({ tier: "free", tierUpdatedAt: STALE }), "active");
});

// ── SLA monthly mail ────────────────────────────────────────────────────────

const HOLD = { planHoldUntil: Date.now() + DAY };
const slaFor = async (userDoc: Record<string, unknown> | null) => {
  if (userDoc) db.put("users", USER, userDoc);
  return ownerSlaEntitlement(USER);
};

test("SLA mail: a Pro account on hold still gets its month", async () => {
  assert.equal(await slaFor({ tier: "pro", tierUpdatedAt: Date.now(), ...HOLD }), true);
});

test("SLA mail: a last known Pro during an outage still gets its month", async () => {
  clerk.users = "error";
  assert.equal(await slaFor({ tier: "pro", tierUpdatedAt: STALE }), true);
});

test("SLA mail: only a confirmed, settled tier without SLA reporting skips the month", async () => {
  assert.equal(await slaFor({ tier: "free", tierUpdatedAt: Date.now() }), false);
  assert.equal(await slaFor({ tier: "nano", tierUpdatedAt: Date.now() }), false);
});

const SLA_WAITS: Array<[string, Record<string, unknown> | null, Partial<typeof clerk>]> = [
  ["Free on hold", { tier: "free", tierUpdatedAt: Date.now(), ...HOLD }, {}],
  ["a Free stored from an answer that was not settled", { tier: "free", tierUpdatedAt: Date.now(), tierUnsettled: true }, {}],
  ["an old Free during an outage", { tier: "free", tierUpdatedAt: STALE }, { users: "error" }],
  ["no tier on record during an outage", null, { users: "error" }],
];
for (const [name, userDoc, answer] of SLA_WAITS) {
  test(`SLA mail: ${name} waits`, async () => {
    Object.assign(clerk, answer);
    assert.equal(await slaFor(userDoc), null);
  });
}

// ── Recompute (admin) ───────────────────────────────────────────────────────

type Answer = { done: boolean; stats: { recomputed: number; errors: number } };
const recompute = () => (recomputeAllTiers as unknown as { run(r: unknown): Promise<Answer> })
  .run({ auth: { uid: "admin" }, data: {} });
const accounts = (count: number) => {
  db.put("users", "admin", { admin: true });
  clerk.userList = Array.from({ length: count }, (_, i) => `user_r${i}`);
  for (const id of clerk.userList) db.put("users", id, { tier: "pro", subscribedPlanKey: "nano", tierUpdatedAt: 7 });
};
const tiers = () => clerk.userList.map((id) => db.peek("users", id)?.tier);

test("recompute: a failed metadata read skips the user, whose grant would be lost", async () => {
  accounts(2);
  clerk.items = FREE;
  clerk.users = "error";
  assert.equal((await recompute()).stats.errors, 2);
  assert.deepEqual(tiers(), ["pro", "pro"]);
});

test("recompute: a plan we do not know skips the user", async () => {
  accounts(5);
  clerk.items = [item("enterprise", "active")];
  const answer = await recompute();
  assert.deepEqual([answer.done, answer.stats.errors], [true, 5]);
  assert.ok(tiers().every((t) => t === "pro"));
});

test("recompute: stops when Clerk is down", async () => {
  accounts(50);
  clerk.billing = "error";
  await assert.rejects(recompute(), (e: { code?: string }) => e.code === "unavailable");
  assert.equal(clerk.billingCalls, 3);
  assert.ok(tiers().every((t) => t === "pro"));
});

test("recompute: stores what Clerk confirms", async () => {
  accounts(2);
  clerk.items = [item("indie", "active")];
  assert.equal((await recompute()).stats.recomputed, 2);
  assert.deepEqual(tiers(), ["indie", "indie"]);
});
