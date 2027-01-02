import test from "node:test";
import assert from "node:assert/strict";

import {
  deletedAccountCeilingMs,
  isDeletedAccountPurgeDay,
  readPurgeSwitch,
  runDeletedAccountPurge,
  type DeletedAccountPurgeDeps,
  type DeletedAccountPurgeResult,
} from "../deleted-account-purge-policy";
import { buildPurgeStatement, type PurgeRequest } from "../history-retention";

const DAY = 24 * 60 * 60 * 1000;
const SUNDAY = Date.UTC(2027, 0, 3, 4, 45);

interface Row { user: string; at: number }

/** Tables in memory that carry out the request the way the DELETE does. */
function world(seed: Record<string, Row[]>, over: Partial<DeletedAccountPurgeDeps> = {}) {
  const data = structuredClone(seed);
  const requests: Array<{ table: string; request: PurgeRequest }> = [];
  const asked: string[] = [];
  const announced: DeletedAccountPurgeResult[] = [];
  /** How many deletes had been asked for when each list was handed over. */
  const toldAfter: number[] = [];
  const deps: DeletedAccountPurgeDeps = {
    now: SUNDAY,
    floorMs: SUNDAY - 1126 * DAY,
    tables: Object.keys(data).map((name) => ({
      name,
      listCandidates: async (olderThan, floor) => {
        const oldest = new Map<string, number>();
        for (const r of data[name]) {
          if (r.at >= floor && r.at < olderThan) oldest.set(r.user, Math.min(r.at, oldest.get(r.user) ?? Infinity));
        }
        return [...oldest].map(([userId, oldestMs]) => ({ userId, oldestMs }));
      },
      deleteRows: async (request) => {
        requests.push({ table: name, request });
        const before = data[name].length;
        data[name] = data[name].filter((r) =>
          !(r.at >= request.floorMs && request.groups.some((g) => r.at < g.cutoffMs && g.userIds.includes(r.user))));
        return before - data[name].length;
      },
    })),
    readExistingUserIds: async (ids) => new Set(ids.filter((id) => id.startsWith("user_live"))),
    ownsChecks: async () => false,
    isGone: async (id) => { asked.push(id); return !id.startsWith("user_live"); },
    deleteEnabled: true,
    maxAccounts: 50,
    announce: async (found) => { toldAfter.push(requests.length); announced.push(found); },
    ...over,
  };
  return { deps, data, requests, asked, announced, toldAfter };
}

const old = SUNDAY - 20 * DAY;
const seed = (): Record<string, Row[]> => ({
  history: [
    { user: "user_gone", at: old }, { user: "user_gone", at: SUNDAY - 3 * DAY },
    { user: "user_live", at: old }, { user: "user_live2", at: SUNDAY - 900 * DAY },
  ],
  sla: [{ user: "user_gone", at: SUNDAY - 700 * DAY }, { user: "user_live", at: old }, { user: "user_live3", at: old }],
  badges: [{ user: "user_live", at: old }],
});

test("a deleted account loses its rows in every table, and nobody else loses one", async () => {
  const { deps, data, requests, asked, announced, toldAfter } = world(seed());
  const result = await runDeletedAccountPurge(deps);
  assert.deepEqual([toldAfter, announced[0].goneUserIds], [[0], ["user_gone"]]);
  assert.deepEqual(result.goneUserIds, ["user_gone"]);
  assert.deepEqual(data.history.map((r) => r.user), ["user_live", "user_live2"]);
  assert.deepEqual(data.sla.map((r) => r.user), ["user_live", "user_live3"]);
  assert.equal(data.badges.length, 1);
  assert.deepEqual(result.tables, [
    { table: "history", deletedRows: 2, accounts: 1 },
    { table: "sla", deletedRows: 1, accounts: 1 },
  ]);
  // Three accounts with a user doc prove that Clerk answers about our users. No request names them.
  assert.deepEqual(asked, ["user_live", "user_live2", "user_live3", "user_gone"]);
  for (const { request } of requests) assert.deepEqual(request.groups.map((g) => g.userIds), [["user_gone"]]);
  // The DELETE starts at the account's own oldest row.
  assert.equal(requests[0].request.floorMs, old);
});

test("a second run finds nothing to do", async () => {
  const { deps, requests } = world(seed());
  await runDeletedAccountPurge(deps);
  requests.length = 0;
  const again = await runDeletedAccountPurge(deps);
  assert.deepEqual(again, { listOnly: false, goneUserIds: [], kept: [], tables: [] });
  assert.equal(requests.length, 0);
});

test("an id that only looks like the deleted one is another account", async () => {
  const rows = ["user_gone", "user_gone2", "user_gon", "USER_GONE", "user_live", "user_live2", "user_live3"].map((user) => ({ user, at: old }));
  const { deps, data } = world({ history: rows }, { isGone: async (id) => id === "user_gone" });
  await runDeletedAccountPurge(deps);
  assert.deepEqual(data.history.map((r) => r.user), ["user_gone2", "user_gon", "USER_GONE", "user_live", "user_live2", "user_live3"]);
});

test("the statement matches whole ids and is bounded on both sides", async () => {
  const { deps, requests } = world(seed());
  await runDeletedAccountPurge(deps);
  const { query, params } = buildPurgeStatement("p.checks.t", requests[0].request);
  assert.match(query, /user_id IN UNNEST\(@users0\)/);
  assert.match(query, /timestamp >= @floor/);
  assert.match(query, /timestamp < @newestCutoff/);
  assert.deepEqual(params.users0, ["user_gone"]);
  assert.equal((params.newestCutoff as Date).toISOString(), "2027-01-02T00:00:00.000Z");
});

test("anything short of a clear yes keeps the rows", async () => {
  const cases: Array<[string, Partial<DeletedAccountPurgeDeps>]> = [
    ["owns_checks", { ownsChecks: async () => true }],
    ["still_in_clerk", { isGone: async () => false }],
    ["still_in_clerk", { isGone: async (id) => (id === "user_gone" ? undefined as unknown as boolean : false) }],
    ["lookup_failed", { isGone: async (id) => { if (id === "user_gone") throw new Error("Clerk is down"); return false; } }],
    ["lookup_failed", { ownsChecks: async () => { throw new Error("no Firestore"); } }],
  ];
  for (const [reason, over] of cases) {
    const { deps, requests } = world(seed(), over);
    const result = await runDeletedAccountPurge(deps);
    assert.deepEqual(result.kept, [{ userId: "user_gone", reason }]);
    assert.equal(requests.length, 0);
  }
});

test("user docs that can't be read, or none at all, stop the run before any delete", async () => {
  const broken = world(seed(), { readExistingUserIds: async () => { throw new Error("no Firestore"); } });
  await assert.rejects(runDeletedAccountPurge(broken.deps), /no Firestore/);
  const empty = world(seed(), { readExistingUserIds: async () => new Set() });
  assert.equal((await runDeletedAccountPurge(empty.deps)).skipped, "no_account_has_a_user_doc");
  assert.equal(broken.requests.length + empty.requests.length, 0);
});

test("when more than half of all accounts look deleted, nothing is", async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ user: `user_gone${i}`, at: old }));
  const live = Array.from({ length: 10 }, (_, i) => ({ user: `user_live${i}`, at: old }));
  const wrong = world({ history: [...live, ...many(11)] });
  assert.equal((await runDeletedAccountPurge(wrong.deps)).skipped, "too_many_gone");
  assert.equal(wrong.requests.length, 0);
  const fine = world({ history: [...live, ...many(10)] });
  await runDeletedAccountPurge(fine.deps);
  assert.equal(fine.data.history.length, 10);
});

test("rows of yesterday and today wait, and the next Sunday takes them", async () => {
  assert.equal(new Date(deletedAccountCeilingMs(SUNDAY)).toISOString(), "2027-01-02T00:00:00.000Z");
  const fresh = Date.UTC(2027, 0, 2);
  const { deps, data } = world({ history: [
    { user: "user_gone", at: fresh - 1 }, { user: "user_gone", at: fresh }, { user: "user_gone", at: SUNDAY },
    ...["user_live", "user_live2", "user_live3"].map((user) => ({ user, at: old })),
  ] });
  await runDeletedAccountPurge(deps);
  assert.deepEqual(data.history.map((r) => r.at), [fresh, SUNDAY, old, old, old]);
  await runDeletedAccountPurge({ ...deps, now: SUNDAY + 7 * DAY });
  assert.deepEqual(data.history.map((r) => r.user), ["user_live", "user_live2", "user_live3"]);
});

test("a failing table is reported and does not stop the others", async () => {
  const { deps, data } = world(seed());
  deps.tables[0].deleteRows = async () => { throw new Error("quota"); };
  deps.tables[2].listCandidates = async () => { throw new Error("not found"); };
  const result = await runDeletedAccountPurge(deps);
  assert.deepEqual(result.tables, [
    { table: "history", deletedRows: 0, accounts: 1, error: "quota" },
    { table: "sla", deletedRows: 1, accounts: 1 },
    { table: "badges", deletedRows: 0, accounts: 0, error: "not found" },
  ]);
  assert.equal(data.sla.length, 2);
  for (const t of deps.tables) t.listCandidates = async () => { throw new Error("down"); };
  await assert.rejects(runDeletedAccountPurge(deps), /No table could be listed/);
});

test("it works on Sundays only", () => {
  const days = Array.from({ length: 7 }, (_, i) => isDeletedAccountPurgeDay(SUNDAY + i * DAY));
  assert.deepEqual(days, [true, false, false, false, false, false, false]);
});

test("with the switch off a run lists the same accounts and deletes nothing", async () => {
  const on = world(seed());
  const off = world(seed(), { deleteEnabled: false });
  const deleted = await runDeletedAccountPurge(on.deps);
  const listed = await runDeletedAccountPurge(off.deps);
  assert.equal(listed.listOnly, true);
  assert.deepEqual(listed.goneUserIds, deleted.goneUserIds);
  assert.deepEqual(listed.tables, deleted.tables.map((t) => ({ ...t, deletedRows: 0 })));
  assert.deepEqual(off.announced, [listed]);
  assert.equal(off.requests.length, 0);
  assert.deepEqual(off.data, seed());
});

test("only exactly enabled: true turns deleting on, and the cap has its own limit", () => {
  for (const data of [undefined, null, {}, { enabled: "true" }, { enabled: 1 }, { enabled: false }, "x"]) {
    assert.deepEqual(readPurgeSwitch(data), { deleteEnabled: false, maxAccounts: 50 });
  }
  assert.deepEqual(readPurgeSwitch({ enabled: true }), { deleteEnabled: true, maxAccounts: 50 });
  assert.equal(readPurgeSwitch({ enabled: true, maxAccounts: 120 }).maxAccounts, 120);
  assert.equal(readPurgeSwitch({ enabled: true, maxAccounts: 9999 }).maxAccounts, 500);
  for (const bad of [0, -1, 1.5, "90", NaN, Infinity]) assert.equal(readPurgeSwitch({ maxAccounts: bad }).maxAccounts, 50);
});

test("one account over the cap stops the whole run, at the cap it goes on", async () => {
  const rows = [
    ...Array.from({ length: 40 }, (_, i) => ({ user: `user_live${i}`, at: old })),
    ...Array.from({ length: 21 }, (_, i) => ({ user: `user_gone${i}`, at: old })),
  ];
  const over = world({ history: rows }, { maxAccounts: 20 });
  const result = await runDeletedAccountPurge(over.deps);
  assert.equal(result.skipped, "over_the_cap");
  assert.equal(result.goneUserIds.length, 21);
  assert.equal(over.announced.length, 1);
  assert.equal(over.data.history.length, 61);
  const at = world({ history: rows }, { maxAccounts: 21 });
  await runDeletedAccountPurge(at.deps);
  assert.equal(at.data.history.length, 40);
});

test("a Clerk that does not know our own users is not believed about anybody", async () => {
  const cases: Array<DeletedAccountPurgeDeps["isGone"]> = [
    async () => true, // the key of another instance
    async () => { throw new Error("401"); },
    async (id) => !["user_live", "user_live2"].includes(id), // knows two, not three
  ];
  for (const isGone of cases) {
    const { deps, requests, announced } = world(seed(), { isGone });
    assert.equal((await runDeletedAccountPurge(deps)).skipped, "clerk_does_not_know_our_users");
    assert.equal(requests.length, 0);
    assert.deepEqual(announced[0].goneUserIds, []);
  }
});

test("when the list can't be written down, nothing is deleted", async () => {
  const { deps, requests } = world(seed(), { announce: async () => { throw new Error("no Firestore"); } });
  await assert.rejects(runDeletedAccountPurge(deps), /no Firestore/);
  assert.equal(requests.length, 0);
});
