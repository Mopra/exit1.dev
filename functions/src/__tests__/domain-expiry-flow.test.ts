// A domain lookup from start to finish: the schedule and "Check now" share one
// path, each message goes out once, and a text message needs the plan and the
// budget. In-memory Firestore, stubbed lookup, mail and SMS. No network.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, item, resetClerk } from "./fake-clerk";
import type { RdapDomainInfo } from "../rdap-client";

installFakeClerk();

const mails: string[] = [];
const texts: string[] = [];
const gated: string[] = [];
let budgetLeft = true;
let answer: RdapDomainInfo = {};
let duringLookup: (() => Promise<unknown>) | null = null;

/* eslint-disable @typescript-eslint/no-require-imports */
Object.assign(require("../rdap-client") as typeof import("../rdap-client"), {
  queryRdap: async () => {
    const mine = answer;
    const hook = duringLookup;
    duringLookup = null;
    if (hook) await hook();
    return mine;
  },
});
Object.assign(require("../email-send") as typeof import("../email-send"), {
  sendTransactionalEmail: async ({ subject, html }: { subject: string; html: string }) => { mails.push(`${subject}\n${html}`); },
});
Object.assign(require("../alert-sms") as typeof import("../alert-sms"), {
  sendSmsMessage: async (to: string, body: string) => { texts.push(`${to} ${body}`); },
  // The gate every SMS passes: throttle, hourly and monthly budget. Its own rules are tested elsewhere.
  deliverSmsAlert: async ({ smsTier, send }: { smsTier: string; send: () => Promise<void> }) => {
    gated.push(smsTier);
    if (!budgetLeft) return "throttled";
    await send();
    return "sent";
  },
});
const { firestore } = require("../init") as typeof import("../init");
const di = require("../domain-intelligence") as typeof import("../domain-intelligence");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
const DAY = 24 * 60 * 60 * 1000;
const db = new FakeFirestore();
db.install(firestore);

let n = 0;
let USER = "";
beforeEach(() => {
  db.reset();
  resetClerk();
  clerk.items = [item("pro", "active")];
  mails.length = 0;
  texts.length = 0;
  gated.length = 0;
  budgetLeft = true;
  duringLookup = null;
  USER = `user_flow${++n}`;
  db.put("users", USER, { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: Date.now() });
  db.put("emailSettings", USER, { userId: USER, enabled: true, recipients: ["a@example.com"], events: ["website_down"] });
});

/** The fake keeps a dotted key as it is. Put it where the real one would, for the next read. */
const settle = () => {
  const doc = { ...db.peek("checks", "c1")! };
  const domainExpiry = { ...(doc.domainExpiry as Doc) };
  for (const [key, value] of Object.entries(doc)) {
    if (key.startsWith("domainExpiry.")) domainExpiry[key.slice("domainExpiry.".length)] = value;
  }
  db.put("checks", "c1", { ...doc, domainExpiry });
  return domainExpiry;
};
const watch = (expiry: Doc, extra: Doc = {}) => db.put("checks", "c1", {
  userId: USER, type: "website", url: "https://www.a.com", name: "A", userTier: "pro",
  "domainExpiry.enabled": true, "domainExpiry.nextCheckAt": 1,
  domainExpiry: { enabled: true, domain: "a.com", nextCheckAt: 1, alertThresholds: [30, 1], alertsSent: [], ...expiry }, ...extra,
});
const schedule = async () => {
  db.put("checks", "c1", { ...db.peek("checks", "c1")!, "domainExpiry.nextCheckAt": 1 });
  await di.runDomainExpiryCheck();
  return settle();
};
const refresh = async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (di.refreshDomainExpiry as any).run({ data: { checkId: "c1" }, auth: { uid: USER, token: {} }, rawRequest: { headers: {} } });
  return settle();
};
const subjects = () => mails.map((mail) => mail.split("\n")[0]);

test("a renewal found by Check now clears the marks and is told once, also after the next run", async () => {
  watch({ expiryDate: Date.now() + 5 * DAY, alertsSent: [30] });
  answer = { expiryDate: Date.now() + 370 * DAY, registryStatus: ["active"] };
  assert.deepEqual((await refresh()).alertsSent, []);
  await schedule();
  await refresh();
  assert.deepEqual(subjects(), ["Domain Renewed: a.com"]);
});

test("Check now in the middle of a scheduled look: one message, and the later answer stays", async () => {
  watch({ expiryDate: Date.now() + 5 * DAY, alertsSent: [30] });
  const old = { expiryDate: Date.now() + 5 * DAY, registryStatus: ["active"] };
  const renewed = { expiryDate: Date.now() + 370 * DAY, registryStatus: ["active"] };
  answer = old;
  duringLookup = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    answer = renewed;
    await refresh();
  };
  const stored = await schedule();
  assert.equal(stored.expiryDate, renewed.expiryDate);
  assert.deepEqual(subjects(), ["Domain Renewed: a.com"]);
});

test("extended by the registry: a mail that asks to check the payment, looked at again within a day", async () => {
  watch({ expiryDate: Date.now() - DAY, alertsSent: [30, 1, 0] });
  answer = { expiryDate: Date.now() + 364 * DAY, registryStatus: ["auto renew period"] };
  const stored = await schedule();
  await schedule();
  assert.deepEqual(subjects(), ["Check your domain renewal: a.com"]);
  assert.match(mails[0], /registrar that it was paid/);
  assert.doesNotMatch(mails[0], /Expires in/);
  assert.ok(Number(stored.nextCheckAt) <= Date.now() + DAY);
});

test("expired: told once; a paused check is told nothing", async () => {
  watch({ expiryDate: Date.now() - DAY / 2, alertsSent: [30, 1] });
  answer = { expiryDate: Date.now() - DAY / 2, registryStatus: ["active"] };
  assert.equal((await schedule()).status, "expired");
  await schedule();
  await refresh();
  assert.deepEqual(subjects(), ["DOMAIN EXPIRED: a.com"]);

  mails.length = 0;
  watch({ expiryDate: answer.expiryDate, alertsSent: [30, 1] }, { disabled: true });
  await refresh();
  assert.deepEqual(mails, []);
});

const withSms = () => db.put("smsSettings", USER, {
  userId: USER, enabled: true, events: ["domain_expired"], recipients: Array.from({ length: 12 }, (_, i) => `+45200000${10 + i}`),
});

test("SMS: sent on Pro, at most ten phones, as one alert; none when the budget is used", async () => {
  withSms();
  watch({ expiryDate: Date.now() - DAY / 2, alertsSent: [30, 1] });
  answer = { expiryDate: Date.now() - DAY / 2, registryStatus: ["active"] };
  await schedule();
  assert.equal(texts.length, 10);
  assert.match(texts[0], /DOMAIN EXPIRED: a\.com/);
  assert.deepEqual(gated, ["pro"]);

  budgetLeft = false;
  texts.length = 0;
  watch({ expiryDate: answer.expiryDate, alertsSent: [30, 1] });
  await schedule();
  assert.deepEqual(texts, []);
});

test("SMS: not on Nano, whatever the settings say", async () => {
  clerk.items = [item("nano", "active")];
  db.put("users", USER, { tier: "nano", subscribedPlanKey: "nano", tierSource: "clerk", tierUpdatedAt: Date.now() });
  withSms();
  watch({ expiryDate: Date.now() - DAY / 2, alertsSent: [30, 1] }, { userTier: "nano" });
  answer = { expiryDate: Date.now() - DAY / 2, registryStatus: ["active"] };
  await schedule();
  assert.deepEqual([texts, gated], [[], []]);
  assert.equal(mails.length, 1);
});

test("bulk enable: 650 checks in one call, a domain that comes twice is watched once", async () => {
  const ids = Array.from({ length: 650 }, (_, i) => `b${i}`);
  ids.forEach((id, i) => db.put("checks", id, { userId: USER, name: id, url: `https://www.site${i === 649 ? 0 : i}.com` }));
  const bulk = (checkIds: unknown[]) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (di.bulkEnableDomainExpiry as any).run({ data: { checkIds }, auth: { uid: USER, token: {} }, rawRequest: { headers: {} } });
  const { data } = await bulk([...ids, "", 7]);
  assert.deepEqual(data.results.slice(0, 650).map((r: { checkId: string }) => r.checkId), ids);
  assert.equal(data.results.filter((r: { success: boolean }) => r.success).length, 649);
  assert.equal(data.results[649].error, 'Domain "site0.com" is already monitored on check "b0"');
  assert.equal(data.results[650].error, "Check not found");
  assert.equal((db.peek("checks", "b648")!.domainExpiry as Doc).enabled, true);
  assert.equal(db.peek("checks", "b649")!.domainExpiry, undefined);
  await assert.rejects(bulk(Array.from({ length: 1001 }, (_, i) => `x${i}`)), { code: "invalid-argument" });
});
