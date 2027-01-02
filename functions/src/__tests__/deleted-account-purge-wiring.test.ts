// The real deleted-account-purge.ts, with BigQuery, Clerk and the mail stubbed
// and Firestore in memory: the switch, the list, the failures and the owner mail.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import type { PurgeCandidate, PurgeRequest } from "../history-retention";

/* eslint-disable @typescript-eslint/no-require-imports */
const retention = require("../bigquery-retention") as Record<string, unknown>;
const entitlement = require("../clerk-entitlement") as Record<string, unknown>;
const mail = require("../email-send") as Record<string, unknown>;
const { firestore } = require("../init") as typeof import("../init");
/* eslint-enable @typescript-eslint/no-require-imports */

const DAY = 24 * 60 * 60 * 1000;
const SUNDAY = Date.UTC(2027, 0, 3, 4, 45);
const MONDAY = SUNDAY + DAY;
const SWITCH = ["system_settings", "deleted_account_purge"] as const;

const TABLES: Array<[list: string, remove: string]> = [
  ["listAccountsWithOldHistory", "purgeOldCheckHistory"],
  ["listAccountsWithOldSummaries", "purgeOldDailySummaries"],
  ["listAccountsWithOldReports", "purgeOldReports"],
  ["listAccountsInSlaDaily", "purgeSlaDaily"],
  ["listAccountsInBadgeViews", "purgeBadgeViews"],
  ["listAccountsInOnboarding", "purgeOnboarding"],
];

let db = new FakeFirestore();
let accounts: string[] = [];
let inClerk = new Set<string>();
let clerkFailsFor = new Set<string>();
let deletes: Array<{ name: string; request: PurgeRequest; listed: unknown }> = [];
let broken = new Set<string>();
let mails: Array<{ to: string; text: string; category: string }> = [];
let mailFails = false;
let listings = 0;

const replace = (module: Record<string, unknown>, name: string, fn: unknown) => {
  assert.equal(typeof module[name], "function", `${name} exists`);
  Object.defineProperty(module, name, { value: fn, configurable: true, writable: true, enumerable: true });
};
for (const [list, remove] of TABLES) {
  replace(retention, list, async (): Promise<PurgeCandidate[]> => {
    listings++;
    if (broken.has(list)) throw new Error("quota");
    return accounts.map((userId) => ({ userId, oldestMs: SUNDAY - 20 * DAY }));
  });
  replace(retention, remove, async (request: PurgeRequest) => {
    deletes.push({ name: remove, request, listed: db.peek("deletedAccountPurge", "lastRun")?.goneUserIds });
    return 7;
  });
}
replace(entitlement, "isGoneFromClerk", async (uid: string) => {
  if (clerkFailsFor.has(uid)) throw new Error("no answer");
  return !inClerk.has(uid);
});
replace(mail, "isTransactionalEmailConfigured", () => true);
replace(mail, "sendTransactionalEmail", async (input: { to: string; text: string; category: string }) => {
  if (mailFails) throw new Error("mail is down");
  mails.push(input);
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { runDeletedAccountDataPurge, runDeletedAccountListOnly } = require("../deleted-account-purge") as typeof import("../deleted-account-purge");

const LIVE = ["user_live1", "user_live2", "user_live3"];
const lastRun = () => db.peek("deletedAccountPurge", "lastRun");

beforeEach(() => {
  db = new FakeFirestore();
  db.install(firestore);
  accounts = [...LIVE, "user_gone", "user_nodoc", "user_checks"];
  inClerk = new Set([...LIVE, "user_nodoc"]);
  clerkFailsFor = new Set();
  broken = new Set();
  deletes = [];
  mails = [];
  mailFails = false;
  listings = 0;
  for (const id of LIVE) db.put("users", id, { tier: "free" });
  db.put("checks", "c1", { userId: "user_checks" });
});

test("without the switch a Sunday run writes the list and deletes nothing", async () => {
  for (const doc of [null, { enabled: "true" }, { enabled: false }]) {
    if (doc) db.put(...SWITCH, doc);
    await runDeletedAccountDataPurge(SUNDAY);
  }
  assert.deepEqual(deletes, []);
  assert.equal(mails.length, 0);
  const run = lastRun()!;
  assert.deepEqual([run.listOnly, run.accounts, run.goneUserIds], [true, 1, ["user_gone"]]);
  assert.deepEqual(run.kept, [{ userId: "user_nodoc", reason: "still_in_clerk" }, { userId: "user_checks", reason: "owns_checks" }]);
  assert.equal((run.tables as unknown[]).length, 6);
});

test("with the switch on each table is asked to delete the one gone account, after the list is written", async () => {
  db.put(...SWITCH, { enabled: true });
  await runDeletedAccountDataPurge(SUNDAY);
  assert.deepEqual(deletes.map((d) => d.name), TABLES.map(([, remove]) => remove));
  for (const { request, listed } of deletes) {
    assert.deepEqual(request.groups.map((g) => g.userIds), [["user_gone"]]);
    assert.deepEqual(listed, ["user_gone"]);
  }
  assert.equal(lastRun()!.listOnly, false);
  assert.deepEqual(db.ids("users"), LIVE);
});

test("a run by hand only lists, on any day, also with the switch on", async () => {
  db.put(...SWITCH, { enabled: true, maxAccounts: 500 });
  for (const now of [SUNDAY, MONDAY]) assert.deepEqual((await runDeletedAccountListOnly(now)).goneUserIds, ["user_gone"]);
  assert.deepEqual(deletes, []);
  assert.equal(lastRun()!.listOnly, true);
});

test("on other days BigQuery is not touched", async () => {
  db.put(...SWITCH, { enabled: true });
  await runDeletedAccountDataPurge(MONDAY);
  assert.equal(listings, 0);
  assert.equal(lastRun(), undefined);
});

test("the cap: a list may be longer, a run that deletes fails and says so", async () => {
  accounts.push("user_gone2");
  db.put(...SWITCH, { enabled: false, maxAccounts: 1 });
  await runDeletedAccountDataPurge(SUNDAY);
  assert.deepEqual(lastRun()!.goneUserIds, ["user_gone", "user_gone2"]);
  assert.equal(mails.length, 0);
  db.put(...SWITCH, { enabled: true, maxAccounts: 1 });
  await assert.rejects(runDeletedAccountDataPurge(SUNDAY), /over_the_cap/);
  assert.deepEqual(deletes, []);
  assert.match(mails[0].text, /over_the_cap \(2 accounts, limit 1\)/);
});

test("every kind of failure is thrown and mailed to the owner, without account ids", async () => {
  const cases: Array<[RegExp, () => void]> = [
    [/clerk_does_not_know_our_users/, () => { inClerk.clear(); }],
    [/1 accounts could not be looked up/, () => { clerkFailsFor.add("user_gone"); }],
    [/table reports: quota/, () => { broken.add("listAccountsWithOldReports"); }],
    [/No table could be listed/, () => { for (const [list] of TABLES) broken.add(list); }],
    [/no_account_has_a_user_doc/, () => { for (const id of LIVE) db.data.get("users")!.delete(id); }],
  ];
  for (const [expected, arrange] of cases) {
    for (const id of LIVE) { db.put("users", id, { tier: "free" }); inClerk.add(id); }
    clerkFailsFor.clear();
    broken.clear();
    mails = [];
    arrange();
    await assert.rejects(runDeletedAccountDataPurge(SUNDAY), expected);
    assert.deepEqual(mails.map((m) => [m.to, m.category]), [["morten@exit1.dev", "internal"]]);
    assert.match(mails[0].text, expected);
    assert.doesNotMatch(mails[0].text, /user_gone|user_live/);
  }
  assert.deepEqual(deletes, []);
});

test("pending contacts are tried every night, also when deleting is off, and a failure does not stop the rest", async () => {
  db.put("pendingContactErasures", "user_gone", { addresses: [{ email: "gone@a.com", own: true }], signupDay: null, createdAt: MONDAY });
  clerkFailsFor.add("user_gone");
  await assert.rejects(runDeletedAccountDataPurge(MONDAY), /1 email contacts not erased: no answer/);
  assert.equal(mails.length, 1);
  assert.doesNotMatch(mails[0].text, /gone@a\.com/);
  await assert.rejects(runDeletedAccountDataPurge(SUNDAY), /email contacts not erased.*BigQuery/);
  assert.deepEqual(lastRun()!.goneUserIds, []);
  assert.deepEqual(db.ids("pendingContactErasures"), ["user_gone"]);
});

test("a mail that can't be sent does not hide the failure", async () => {
  mailFails = true;
  inClerk.clear();
  await assert.rejects(runDeletedAccountDataPurge(SUNDAY), /clerk_does_not_know_our_users/);
});
