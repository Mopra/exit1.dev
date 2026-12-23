// Runs the real callables against an in-memory Firestore and a stubbed Clerk.
//
// 1. What a view-only guest can read, and when it stops.
// 2. That everything else refuses them. The list of callables is read from the
//    source, so a new one that serves team accounts is tested without anyone
//    adding it here.

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { HttpsError } from "firebase-functions/v2/https";
import { FakeFirestore } from "./fake-firestore";

const OWNER = "user_owner";
const OTHER = "user_other";
const GUEST = "user_guest";
const MARKER = "MARKERSECRET";

// Secrets are read from the environment, and Clerk is reached through fetch.
// Both must be in place before the modules load.
process.env.CLERK_SECRET_KEY_PROD = "sk_test_prod";
process.env.CLERK_SECRET_KEY_DEV = "";
const clerk = { pro: new Set<string>(), down: false, billingDown: false, unverified: new Set<string>() };
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert.equal(url.hostname, "api.clerk.com", `no network in tests: ${url}`);
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (clerk.down) return reply({ errors: [{ code: "oops", message: "down" }] }, 500);
  const uid = url.pathname.match(/\/users\/([^/]+)/)?.[1] ?? "";
  if (url.pathname.includes("/billing/")) {
    if (clerk.billingDown) return reply({ errors: [{ code: "oops", message: "down" }] }, 500);
    return reply({
      object: "commerce_subscription", id: "sub", status: "active",
      subscription_items: [{ object: "commerce_subscription_item", id: "item", status: "active", plan: { id: "p", slug: clerk.pro.has(uid) ? "pro" : "nanov2", name: "x" } }],
    });
  }
  return reply({
    object: "user", id: uid, first_name: uid, last_name: null, primary_email_address_id: "e1", public_metadata: {},
    email_addresses: [{ object: "email_address", id: "e1", email_address: `${uid}@example.com`, verification: { status: clerk.unverified.has(uid) ? "unverified" : "verified", strategy: "x" }, linked_to: [] }],
    phone_numbers: [], web3_wallets: [], external_accounts: [],
  });
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { BigQuery } = require("@google-cloud/bigquery") as typeof import("@google-cloud/bigquery");
const team = require("../team") as typeof import("../team");
const shared = require("../shared-checks") as typeof import("../shared-checks");
const access = require("../team-access") as typeof import("../team-access");
const users = require("../users") as typeof import("../users");
const { openCheckRef, sealCheckRef } = require("../shared-check-ref") as typeof import("../shared-check-ref");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

const queries: Array<{ query: string; params: Record<string, unknown>; maximumBytesBilled?: string }> = [];
let historyRows: unknown[] = [];
BigQuery.prototype.query = (async (q: (typeof queries)[number]) => {
  queries.push(q);
  return [historyRows];
}) as never;

type Callable = { run(request: unknown): Promise<unknown> };
const callAs = (fn: unknown, uid: string | null, data: unknown = {}) =>
  (fn as Callable).run({ auth: uid ? { uid, token: {} } : undefined, data, rawRequest: { headers: {} }, acceptsStreaming: false });

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    const { code, message } = error as HttpsError;
    return { code, message };
  }
  return { code: "none", message: "the call succeeded" };
}

interface ListedAccount { state: string; folders: string[]; checks: Array<{ id: string }> }
const list = async (uid = GUEST) => {
  const res = await callAs(shared.listSharedChecks, uid) as { data: { accounts: ListedAccount[] } };
  return res.data.accounts;
};
const listedIds = async () =>
  (await list()).flatMap((a) => a.checks.map((c) => openCheckRef("sk_test_prod", GUEST, c.id)?.checkId)).sort();
/** The ref a guest would hold for a check, also for one they were never given. */
const refFor = (checkId: string, guestUid = GUEST, ownerUid = checkId === "others" ? OTHER : OWNER) =>
  sealCheckRef("sk_test_prod", guestUid, { ownerUid, checkId });
const rawHistory = (checkId: unknown) => callAs(shared.getSharedCheckHistory, GUEST, { checkId });
const history = (checkId: string) => rawHistory(refFor(checkId));
const NOT_FOUND = { code: "not-found", message: "Check not found" };

const check = (userId: string, folder: string | null, extra: object = {}) => ({
  userId, folder, name: "Check", url: "https://example.com", status: "online", ...extra,
});

// The list limiter counts per minute in memory, so every test starts two minutes later.
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

beforeEach(() => {
  clockOffset += 2 * 60_000;
  db.reset();
  queries.length = 0;
  historyRows = [];
  clerk.pro = new Set([OWNER, OTHER]);
  clerk.down = false;
  clerk.billingDown = false;
  clerk.unverified.clear();
  db.put("users", OWNER, { tier: "pro" });
  db.put("users", OTHER, { tier: "pro" });
  db.put("teamFolderMembers", `${OWNER}_${GUEST}`, {
    ownerUid: OWNER, memberUid: GUEST, folders: ["A"], email: `${GUEST}@example.com`, ownerName: "Owner", joinedAt: 1,
  });
  db.put("checks", "inA", check(OWNER, "A"));
  db.put("checks", "inSub", check(OWNER, "A/sub"));
  db.put("checks", "inOld", check(OWNER, "A-old", { name: "FORBIDDEN-old" }));
  db.put("checks", "inB", check(OWNER, "B", { name: "FORBIDDEN-b" }));
  db.put("checks", "noFolder", check(OWNER, null, { name: "FORBIDDEN-none" }));
  db.put("checks", "others", check(OTHER, "A", { name: "FORBIDDEN-other" }));
  db.put("status_pages", "page1", { userId: OWNER, visibility: "private", checkIds: ["inA"] });
});

// ── What a guest can read ───────────────────────────────────────────────────

test("the list holds the checks in A and A/sub, nothing else", async () => {
  assert.deepEqual(await listedIds(), ["inA", "inSub"]);
  assert.doesNotMatch(JSON.stringify(await list()), /FORBIDDEN/);
});

test("the list reads only the fields it needs", async () => {
  await list();
  const fields = db.selects.find((s) => s.collection === "checks")?.fields ?? [];
  assert.ok(fields.length > 0);
  for (const secret of ["requestHeaders", "requestBody", "heartbeatToken", "responseValidation", "severity"]) {
    assert.ok(!fields.includes(secret), secret);
  }
});

test("signed out gets nothing", async () => {
  assert.equal((await refusal(callAs(shared.listSharedChecks, null))).code, "unauthenticated");
  assert.equal((await refusal(callAs(shared.getSharedCheckHistory, null, { checkId: "inA" }))).code, "unauthenticated");
});

test("an accountId in the payload changes nothing", async () => {
  const res = await callAs(shared.listSharedChecks, "user_stranger", { accountId: OWNER }) as { data: { accounts: unknown[] } };
  assert.deepEqual(res.data.accounts, []);
});

test("history works in the folder, bounded to 7 days and capped", async () => {
  historyRows = [{ hour_ms: 3600000, down_count: 1, avg_ms: 5, last_error: `HTTP 500 ${MARKER}`, target_ip: MARKER }];
  const before = Date.now();
  const res = await history("inSub");
  assert.deepEqual(res, { success: true, data: { hours: [{ hour: 3600000, down: true, avgResponseTime: 5, lastError: "HTTP 500" }] } });
  assert.equal(queries.length, 1);
  assert.match(queries[0].query, /timestamp >= @start/);
  assert.match(queries[0].query, /user_id = @ownerUid/);
  assert.equal(queries[0].params.ownerUid, OWNER);
  assert.ok(before - (queries[0].params.start as Date).getTime() <= 7 * 24 * 60 * 60 * 1000);
});

test("forbidden, missing and malformed check ids give one and the same answer", async () => {
  for (const id of ["inB", "inOld", "noFolder", "others", "missing"]) {
    assert.deepEqual(await refusal(history(id)), NOT_FOUND, id);
  }
  const mine = refFor("inA");
  const wrong = [
    "inA", "inB", "", "a/b", "../x", null, undefined, 7, { id: "inA" }, ["inA"], [mine],
    refFor("inA", "user_stranger"), refFor("inA", GUEST, OTHER), refFor("others", GUEST, OWNER),
    `${mine}A`, mine.slice(0, -2), `${mine[0] === "A" ? "B" : "A"}${mine.slice(1)}`, "A".repeat(80),
  ];
  for (const id of wrong) assert.deepEqual(await refusal(rawHistory(id)), NOT_FOUND, JSON.stringify(id));
  assert.equal(queries.length, 0, "BigQuery was asked for a check the guest may not see");
});

test("secrets on the check never reach a response", async () => {
  db.put("checks", "inA", check(OWNER, "A", {
    name: `https://u:${MARKER}@example.com/?k=${MARKER}`,
    url: `https://u:${MARKER}@example.com/a?key=${MARKER}#${MARKER}`,
    status: "offline",
    lastError: `Response did not contain expected text: "${MARKER}"`,
    requestHeaders: { Authorization: MARKER }, requestBody: MARKER, heartbeatToken: MARKER, notes: MARKER,
    responseValidation: { containsText: [MARKER] }, lastPingMetadata: { message: MARKER }, targetIp: MARKER,
  }));
  db.put("checks", "inSub", check(OWNER, "A/sub", { type: "heartbeat", name: `heartbeat://${MARKER}`, url: `heartbeat://${MARKER}`, heartbeatToken: MARKER }));
  historyRows = [{ hour_ms: 3600000, down_count: 1, avg_ms: 5, last_error: MARKER }];
  const everything = JSON.stringify([await list(), await history("inA"), await history("inSub")]);
  assert.doesNotMatch(everything, new RegExp(MARKER));
  assert.match(everything, /https:\/\/example\.com\/a/);
});

test("a guest never learns the real check id, which opens the public badge for good", async () => {
  const text = JSON.stringify(await list());
  assert.doesNotMatch(text, /"id":"in(A|Sub)"/);
  assert.equal(JSON.stringify(await list()), text, "the refs must stay the same between refreshes");
  assert.notEqual(refFor("inA"), refFor("inA", "user_stranger"));
});

test("a missing check, a check elsewhere and a made-up id take the same reads", async () => {
  const readsFor = async (id: unknown) => {
    db.reads.length = 0;
    assert.deepEqual(await refusal(rawHistory(id)), NOT_FOUND);
    return db.reads.filter((c) => c !== "callable_rate_limits").sort();
  };
  for (const id of ["missing", "inB", "inA", "others", "a/b"]) assert.deepEqual(await readsFor(id), [], id);
  // A ref from before the check was deleted or moved: the check and the grant are read either way.
  for (const id of ["missing", "inB", "noFolder", "others"]) {
    assert.deepEqual(await readsFor(refFor(id)), ["checks", "teamFolderMembers"], id);
  }
});

test("the list does not load checks from a folder that only starts with the same letters", async () => {
  const seen: string[] = [];
  const peek = db.peek.bind(db);
  db.peek = (c, id) => { if (c === "checks") seen.push(id); return peek(c, id); };
  try { await list(); } finally { db.peek = peek; }
  assert.deepEqual([...new Set(seen)].sort(), ["inA", "inSub"]);
});

// ── When access stops ───────────────────────────────────────────────────────

async function assertNoAccess() {
  assert.deepEqual(await listedIds(), []);
  assert.deepEqual(await refusal(history("inA")), NOT_FOUND);
}

test("access stops on the next call after the owner removes the guest", async () => {
  assert.deepEqual(await listedIds(), ["inA", "inSub"]);
  await callAs(team.removeFolderGuest, OWNER, { memberUid: GUEST });
  await assertNoAccess();
});

test("access stops on the next call after the guest leaves", async () => {
  await callAs(team.leaveFolderShare, GUEST, { ownerUid: OWNER });
  await assertNoAccess();
});

test("access stops on the next call after the owner's plan ends, even while our copy still says pro", async () => {
  assert.deepEqual(await listedIds(), ["inA", "inSub"]);
  clerk.pro.delete(OWNER);
  assert.equal(db.peek("users", OWNER)?.tier, "pro");
  await assertNoAccess();
  assert.equal((await list())[0].state, "paused");
});

test("a guest's calls never write the owner's plan, and Clerk being down shows nothing", async () => {
  clerk.down = true;
  assert.deepEqual(await listedIds(), []);
  assert.equal((await list())[0].state, "unavailable");
  assert.equal((await refusal(history("inA"))).code, "unavailable");
  assert.deepEqual(await refusal(history("inB")), NOT_FOUND);
  assert.deepEqual(db.peek("users", OWNER), { tier: "pro" });
});

test("access stops on the next call after the check moves out of the folder", async () => {
  await history("inA");
  db.put("checks", "inA", check(OWNER, "B"));
  assert.deepEqual(await listedIds(), ["inSub"]);
  assert.deepEqual(await refusal(history("inA")), NOT_FOUND);
});

test("a broken grant opens nothing", async () => {
  for (const folders of [undefined, [], "A", [""], ["A", null]]) {
    db.put("teamFolderMembers", `${OWNER}_${GUEST}`, { ownerUid: OWNER, memberUid: GUEST, folders });
    await assertNoAccess();
  }
  // Right id, someone else's grant inside.
  db.put("teamFolderMembers", `${OWNER}_${GUEST}`, { ownerUid: OWNER, memberUid: "user_x", folders: ["A"] });
  await assertNoAccess();
});

// ── Invites ─────────────────────────────────────────────────────────────────

const folderInvite = (email: string, folders: unknown = ["A"]) => ({
  ownerUid: OWNER, email, folders, invitedByUid: OWNER, ownerName: "Owner", createdAt: 1, expiresAt: Date.now() + 60_000,
});

test("an invite can only be accepted with the invited, verified address", async () => {
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com", ["B"]));
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_stranger", { inviteId: "i1" }))).code, "permission-denied");
  assert.equal(db.peek("teamFolderMembers", `${OWNER}_user_stranger`), undefined);

  await callAs(team.acceptFolderInvite, "user_new", { inviteId: "i1" });
  assert.deepEqual(db.peek("teamFolderMembers", `${OWNER}_user_new`)?.folders, ["B"]);
  assert.equal(db.peek("teamMembers", `${OWNER}_user_new`), undefined);
  assert.deepEqual(db.ids("teamFolderInvites"), []);
});

test("an address that is not verified accepts and declines nothing, for both kinds of invite", async () => {
  clerk.unverified.add("user_new");
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com"));
  db.put("teamInvites", "i2", { ...folderInvite("user_new@example.com"), role: "editor" });
  for (const [fn, inviteId] of [
    [team.acceptFolderInvite, "i1"], [team.declineFolderInvite, "i1"], [team.acceptTeamInvite, "i2"], [team.declineTeamInvite, "i2"],
  ] as const) {
    assert.equal((await refusal(callAs(fn, "user_new", { inviteId }))).code, "permission-denied");
  }
  const { data } = await callAs(team.getTeamContext, "user_new") as { data: { invites: unknown[]; folderInvites: unknown[] } };
  assert.deepEqual([data.invites, data.folderInvites], [[], []]);
  assert.deepEqual([db.ids("teamInvites"), db.ids("teamFolderInvites")], [["i2"], ["i1"]]);
});

test("an expired or broken invite gives nothing", async () => {
  db.put("teamFolderInvites", "old", { ...folderInvite("user_new@example.com"), expiresAt: 1 });
  db.put("teamFolderInvites", "empty", folderInvite("user_new@example.com", []));
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_new", { inviteId: "old" }))).code, "failed-precondition");
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_new", { inviteId: "empty" }))).code, "not-found");
  assert.equal(db.peek("teamFolderMembers", `${OWNER}_user_new`), undefined);
});

test("nobody is both a full member and a guest", async () => {
  db.put("teamMembers", `${OWNER}_user_full`, { ownerUid: OWNER, memberUid: "user_full", role: "viewer", email: "user_full@example.com" });
  db.put("teamFolderInvites", "i1", folderInvite("user_full@example.com"));
  db.put("teamInvites", "i2", { ...folderInvite(`${GUEST}@example.com`), role: "editor" });
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_full", { inviteId: "i1" }))).code, "failed-precondition");
  assert.equal((await refusal(callAs(team.acceptTeamInvite, GUEST, { inviteId: "i2" }))).code, "failed-precondition");
  assert.equal(db.peek("teamFolderMembers", `${OWNER}_user_full`), undefined);
  assert.equal(db.peek("teamMembers", `${OWNER}_${GUEST}`), undefined);

  assert.equal((await refusal(callAs(team.inviteFolderGuest, OWNER, { email: "user_full@example.com", folders: ["A"] }))).code, "already-exists");
  assert.equal((await refusal(callAs(team.inviteTeamMember, OWNER, { email: `${GUEST}@example.com`, role: "viewer" }))).code, "already-exists");
});

test("guests and their invites take seats, for both kinds of invite", async () => {
  for (let i = 0; i < 8; i++) {
    db.put("teamFolderMembers", `${OWNER}_g${i}`, { ownerUid: OWNER, memberUid: `g${i}`, folders: ["A"], email: `g${i}@example.com`, joinedAt: 1 });
  }
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com"));
  const { data } = await callAs(team.getTeam, OWNER) as { data: { seats: { used: number; total: number } } };
  assert.deepEqual(data.seats, { used: 10, total: 10 });
  assert.equal((await refusal(callAs(team.inviteTeamMember, OWNER, { email: "late@example.com", role: "viewer" }))).code, "resource-exhausted");
  assert.equal((await refusal(callAs(team.inviteFolderGuest, OWNER, { email: "late@example.com", folders: ["A"] }))).code, "resource-exhausted");

  db.put("teamMembers", `${OWNER}_m`, { ownerUid: OWNER, memberUid: "m", role: "viewer", email: "m@example.com" });
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_new", { inviteId: "i1" }))).code, "resource-exhausted");
});

test("only the owner handles guests, and only their own", async () => {
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com"));
  assert.equal((await refusal(callAs(team.revokeFolderInvite, OTHER, { inviteId: "i1" }))).code, "not-found");
  assert.equal((await refusal(callAs(team.removeFolderGuest, OTHER, { memberUid: GUEST }))).code, "not-found");
  db.put("teamMembers", `${OWNER}_ed`, { ownerUid: OWNER, memberUid: "ed", role: "editor", email: "ed@example.com" });
  assert.equal((await refusal(callAs(team.removeFolderGuest, "ed", { accountId: OWNER, memberUid: GUEST }))).code, "permission-denied");
  assert.equal((await refusal(callAs(team.inviteFolderGuest, "ed", { accountId: OWNER, email: "x@example.com", folders: ["A"] }))).code, "permission-denied");
  const { data } = await callAs(team.getTeam, "ed", { accountId: OWNER }) as { data: { folderMembers: unknown[]; folderInvites: unknown[] } };
  assert.deepEqual([data.folderMembers, data.folderInvites], [[], []]);
});

test("deleting an account removes its guests, its invites and what others shared with it", async () => {
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com"));
  db.put("teamFolderMembers", `${OTHER}_${OWNER}`, { ownerUid: OTHER, memberUid: OWNER, folders: ["A"] });
  db.put("teamFolderMembers", `${OTHER}_${GUEST}`, { ownerUid: OTHER, memberUid: GUEST, folders: ["A"] });
  await users.deleteAllUserData(OWNER);
  assert.deepEqual(db.ids("teamFolderMembers"), [`${OTHER}_${GUEST}`]);
  assert.deepEqual(db.ids("teamFolderInvites"), []);
});

test("resending an invite while it is being accepted leaves no open invite behind", async () => {
  // A left-over invite would let the person back in after the owner removes them.
  db.put("teamInvites", "i1", { ...folderInvite("user_new@example.com"), role: "editor" });
  db.beforeNextCommitTo("teamInvites", () => callAs(team.acceptTeamInvite, "user_new", { inviteId: "i1" }));
  assert.equal((await refusal(callAs(team.inviteTeamMember, OWNER, { email: "user_new@example.com", role: "editor" }))).code, "already-exists");
  assert.ok(db.peek("teamMembers", `${OWNER}_user_new`));
  assert.deepEqual(db.ids("teamInvites"), []);

  db.put("teamFolderInvites", "i2", folderInvite("user_g2@example.com"));
  db.beforeNextCommitTo("teamFolderInvites", () => callAs(team.acceptFolderInvite, "user_g2", { inviteId: "i2" }));
  assert.equal((await refusal(callAs(team.inviteFolderGuest, OWNER, { email: "user_g2@example.com", folders: ["B"] }))).code, "already-exists");
  assert.deepEqual(db.ids("teamFolderInvites"), []);
});

test("two invites to one address at the same moment leave one", async () => {
  db.beforeNextCommitTo("teamFolderInvites", () => callAs(team.inviteTeamMember, OWNER, { email: "user_new@example.com", role: "editor" }));
  await callAs(team.inviteFolderGuest, OWNER, { email: "user_new@example.com", folders: ["A"] });
  assert.equal(db.ids("teamInvites").length + db.ids("teamFolderInvites").length, 1);
});

test("a role lowered while the invite is being accepted is the role that counts", async () => {
  db.put("teamInvites", "i1", { ...folderInvite("user_new@example.com"), role: "editor" });
  db.beforeNextCommitTo("teamMembers", () => callAs(team.inviteTeamMember, OWNER, { email: "user_new@example.com", role: "viewer" }));
  const res = await callAs(team.acceptTeamInvite, "user_new", { inviteId: "i1" }) as { data: { role: string } };
  assert.equal(db.peek("teamMembers", `${OWNER}_user_new`)?.role, "viewer");
  assert.equal(res.data.role, "viewer");
});

test("an invite cancelled while it is being accepted gives nothing", async () => {
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com"));
  db.beforeNextCommitTo("teamFolderMembers", () => callAs(team.revokeFolderInvite, OWNER, { inviteId: "i1" }));
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_new", { inviteId: "i1" }))).code, "not-found");
  assert.equal(db.peek("teamFolderMembers", `${OWNER}_user_new`), undefined);
});

test("the last seat goes to one of two people, and one person gets one kind of access", async () => {
  for (let i = 0; i < 8; i++) {
    db.put("teamMembers", `${OWNER}_m${i}`, { ownerUid: OWNER, memberUid: `m${i}`, role: "viewer", email: `m${i}@example.com` });
  }
  db.put("teamInvites", "i1", { ...folderInvite("user_a@example.com"), role: "viewer" });
  db.put("teamFolderInvites", "i2", folderInvite("user_b@example.com"));
  const seats = await Promise.all([
    refusal(callAs(team.acceptTeamInvite, "user_a", { inviteId: "i1" })),
    refusal(callAs(team.acceptFolderInvite, "user_b", { inviteId: "i2" })),
  ]);
  assert.deepEqual(seats.map((r) => r.code).sort(), ["none", "resource-exhausted"]);

  db.put("teamInvites", "o1", { ...folderInvite("user_c@example.com"), ownerUid: OTHER, role: "viewer" });
  db.put("teamFolderInvites", "o2", { ...folderInvite("user_c@example.com"), ownerUid: OTHER });
  const kinds = await Promise.all([
    refusal(callAs(team.acceptTeamInvite, "user_c", { inviteId: "o1" })),
    refusal(callAs(team.acceptFolderInvite, "user_c", { inviteId: "o2" })),
  ]);
  assert.deepEqual(kinds.map((r) => r.code).sort(), ["failed-precondition", "none"]);
});

test("a used invite link does nothing the second time, and the owner can't join their own account", async () => {
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com"));
  await callAs(team.acceptFolderInvite, "user_new", { inviteId: "i1" });
  await callAs(team.removeFolderGuest, OWNER, { memberUid: "user_new" });
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_new", { inviteId: "i1" }))).code, "not-found");
  assert.equal((await refusal(callAs(team.inviteFolderGuest, OWNER, { email: `${OWNER}@example.com`, folders: ["A"] }))).code, "invalid-argument");
  db.put("teamFolderInvites", "i2", folderInvite(`${OWNER}@example.com`));
  assert.equal((await refusal(callAs(team.acceptFolderInvite, OWNER, { inviteId: "i2" }))).code, "invalid-argument");
});

test("accepting a folder invite never writes the owner's plan", async () => {
  db.put("teamFolderInvites", "i1", folderInvite("user_new@example.com"));
  clerk.billingDown = true;
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_new", { inviteId: "i1" }))).code, "unavailable");
  assert.deepEqual(db.peek("users", OWNER), { tier: "pro" });
  clerk.billingDown = false;
  clerk.pro.delete(OWNER);
  assert.equal((await refusal(callAs(team.acceptFolderInvite, "user_new", { inviteId: "i1" }))).code, "failed-precondition");
});

test("accepting a team invite during a Clerk billing outage does not cut off the team that is there", async () => {
  db.put("teamInvites", "i1", { ...folderInvite("user_new@example.com"), role: "viewer" });
  clerk.billingDown = true;
  assert.equal((await refusal(callAs(team.acceptTeamInvite, "user_new", { inviteId: "i1" }))).code, "unavailable");
  assert.deepEqual(db.peek("users", OWNER), { tier: "pro" });

  // Our copy of the plan is behind Clerk: accepting brings it up to date, or the new member could not get in.
  clerk.billingDown = false;
  db.put("users", OWNER, { tier: "free" });
  await callAs(team.acceptTeamInvite, "user_new", { inviteId: "i1" });
  assert.equal(db.peek("users", OWNER)?.tier, "pro");
  assert.equal((await access.getMemberAccess(OWNER, "user_new")).active, true);
});

test("one address gets at most five invite mails a day from an owner, both kinds together", async () => {
  const invite = (kind: number) => (kind % 2
    ? callAs(team.inviteTeamMember, OWNER, { email: "victim@example.com", role: "viewer" })
    : callAs(team.inviteFolderGuest, OWNER, { email: "Victim@example.com", folders: ["A"] }));
  for (let i = 0; i < 5; i++) await invite(i);
  clockOffset += 2 * 60 * 60_000;
  assert.equal((await refusal(invite(1))).code, "resource-exhausted");
  await callAs(team.inviteFolderGuest, OWNER, { email: "someone@example.com", folders: ["A"] });
});

test("the name in an invite mail can't carry an address or a second line", () => {
  const ownerEmail = "owner@example.com";
  for (const ownerName of ["Pay now https://evil.example", "Account locked: evil.example", "x".repeat(61), " ", null]) {
    assert.equal(team.inviterOf({ ownerName, ownerEmail }), ownerEmail, String(ownerName));
  }
  assert.equal(team.inviterOf({ ownerName: "Ann\r\nBcc: x", ownerEmail }), "Ann Bcc: x");
  assert.equal(team.inviterOf({ ownerName: "J.R. Smith", ownerEmail }), "J.R. Smith");
});

test("a script that keeps asking for the list is stopped by the reads it causes", async () => {
  for (let i = 0; i < 1000; i++) db.put("checks", `c${i}`, check(OWNER, "A"));
  let calls = 0;
  while ((await refusal(list())).code === "none") {
    calls++;
    clockOffset += 61_000;
    assert.ok(calls < 60, "never stopped");
  }
  assert.ok(calls >= 4 && calls <= 12, `${calls} calls`);
  clockOffset += 61 * 60_000;
  assert.equal((await refusal(list())).code, "none");
});

// ── Everything else refuses a guest ─────────────────────────────────────────

const SRC = path.resolve(__dirname, "../../src");
const RESOLVERS = ["resolveAccount", "resolveAccountId", "requireAccountOwner"];

/** Every exported onCall that decides access through team-access.ts, directly or through a helper in its file. */
function teamCallables(): Array<{ file: string; name: string }> {
  const found: Array<{ file: string; name: string }> = [];
  for (const file of readdirSync(SRC).filter((f) => f.endsWith(".ts") && f !== "team-access.ts")) {
    // Without comments: a callable's name in the next one's comment is not a call.
    const source = readFileSync(path.join(SRC, file), "utf8").replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
    if (!RESOLVERS.some((r) => source.includes(`${r}(`))) continue;
    // Top-level declarations start in column 0; each runs to the next one.
    const starts = [...source.matchAll(/^(?:export )?(?:async )?(?:function|const) (\w+)/gm)];
    const parts = starts.map((m, i) => ({
      name: m[1],
      exported: m[0].startsWith("export"),
      body: source.slice(m.index, starts[i + 1]?.index ?? source.length),
    }));
    const guarded = new Set(RESOLVERS);
    for (let grew = true; grew;) {
      grew = false;
      for (const part of parts) {
        if (guarded.has(part.name)) continue;
        const body = part.body.slice(part.body.indexOf(part.name) + part.name.length);
        if ([...guarded].some((g) => new RegExp(`\\b${g}\\(`).test(body))) {
          guarded.add(part.name);
          grew = true;
        }
      }
    }
    for (const part of parts) {
      if (part.exported && guarded.has(part.name) && /\bonCall\b/.test(part.body)) found.push({ file, name: part.name });
    }
  }
  return found;
}

test("every callable that serves team accounts refuses a guest before reading anything", async (t) => {
  const callables = teamCallables();
  assert.ok(callables.length >= 60, `found only ${callables.length} callables: did the parser break?`);
  for (const known of ["updateCheck", "getCheckHistoryBigQuery", "listApiKeys", "getEmailSettings", "getTeam", "exportChecksCsv", "getStatusPageSnapshot"]) {
    assert.ok(callables.some((c) => c.name === known), `${known} is missing from the list`);
  }
  for (const { file, name } of callables) {
    await t.test(name, async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fn = require(`../${file.replace(/\.ts$/, "")}`)[name];
      db.reads.length = 0;
      const refused = await refusal(callAs(fn, GUEST, {
        accountId: OWNER, id: "inA", checkId: "inA", websiteId: "inA", websiteIds: ["inA"], checkIds: ["inA"], statusPageId: "page1",
      }));
      assert.equal(refused.code, "permission-denied", `${name}: ${refused.message}`);
      assert.match(refused.message, /^(You no longer have access to this team\.|Status page is private)$/);
      // status_page_cache: getStatusPageHeartbeat reads it alongside the access check, then refuses.
      const needed = ["teamMembers", "users", "status_pages", "status_page_cache"];
      const touched = new Set(db.reads.filter((c) => !needed.includes(c)));
      assert.deepEqual([...touched], [], `${name} read account data before it refused`);
    });
  }
});

test("API keys, MCP and the live feed refuse a guest", async () => {
  // All three ask getMemberAccess.
  assert.deepEqual(await access.getMemberAccess(OWNER, GUEST), { active: false, role: null });
});

test("the guest collections are read in four files only", () => {
  const allowed = new Set(["folder-access.ts", "shared-checks.ts", "team.ts", "users.ts"]);
  const vps = path.resolve(SRC, "../../vps/src");
  const files = [SRC, vps].flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => path.join(dir, f)));
  const users = files.filter((f) => /teamFolder(Members|Invites)|FOLDER_(MEMBERS|INVITES)_COLLECTION/.test(readFileSync(f, "utf8")));
  assert.deepEqual(users.map((f) => path.basename(f)).filter((f) => !allowed.has(f)), []);
});
