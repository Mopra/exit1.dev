// The user and API key reads and writes of six handler files, against an
// in-memory Firestore and a stubbed Clerk: recordAcquisition, the MCP consent
// callable, the custom domain kill switch, syncAdminStatus, the team access
// resolver and member offboarding. A local recorder around `users`, `apiKeys`
// and `teamMembers` states the exact calls each one sends.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore, auth } = require("../init") as typeof import("../init");
const config = require("../config") as { CUSTOM_DOMAINS_ENABLED: boolean };
const { recordAcquisition } = require("../acquisition") as typeof import("../acquisition");
const { approveMcpAuthorization } = require("../mcp-oauth") as typeof import("../mcp-oauth");
const { checkStatusPageDomain } = require("../custom-domains") as typeof import("../custom-domains");
const { syncAdminStatus } = require("../deploy-mode") as typeof import("../deploy-mode");
const teamAccess = require("../team-access") as typeof import("../team-access");
const team = require("../team") as typeof import("../team");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Call = unknown[];
type Fn = (...args: unknown[]) => unknown;
type Raw = Record<string, Fn> & { id: string };

const db = new FakeFirestore();
db.install(firestore);

/** Every call that reached a recorded collection outside a batch or transaction write, in order. */
let calls: Call[] = [];
const RECORDED = new Set(["users", "apiKeys", "teamMembers"]);

const recordedRef = (name: string, raw: Raw) => ({
  ...raw,
  get: async (...args: unknown[]) => { calls.push(["doc.get", `${name}/${raw.id}`, ...args]); return raw.get(...args); },
  set: async (...args: unknown[]) => { calls.push(["doc.set", `${name}/${raw.id}`, ...args]); return raw.set(...args); },
  update: async (...args: unknown[]) => { calls.push(["doc.update", `${name}/${raw.id}`, ...args]); return raw.update(...args); },
  delete: async (...args: unknown[]) => { calls.push(["doc.delete", `${name}/${raw.id}`, ...args]); return raw.delete(...args); },
});

const recordedQuery = (raw: Record<string, Fn>, chain: Call[]): Record<string, unknown> => ({
  ...raw,
  where: (...args: unknown[]) => recordedQuery(raw.where(...args) as Record<string, Fn>, [...chain, ["where", ...args]]),
  get: async () => { calls.push([...chain, ["get"]]); return raw.get(); },
});

const plainCollection = firestore.collection as unknown as (name: string) => Record<string, Fn>;
Object.assign(firestore, {
  collection: (name: string) => {
    const raw = plainCollection(name);
    if (!RECORDED.has(name)) return raw;
    return {
      ...recordedQuery(raw, [["collection", name]]),
      doc: (...args: unknown[]) => recordedRef(name, raw.doc(...args) as Raw),
    };
  },
});

const OWNER = "user_owner";
const MEMBER = "user_member";
const OTHER = "user_other";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc, uid = OWNER) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;

const usersCalls = () => calls.filter((c) => typeof c[1] === "string" && (c[1] as string).startsWith("users/"));

let createdAt = Date.now();
Object.assign(auth, {
  getUser: async () => ({ metadata: { creationTime: new Date(createdAt).toUTCString() } }),
});

beforeEach(() => {
  db.reset();
  resetClerk();
  calls = [];
  createdAt = Date.now();
  config.CUSTOM_DOMAINS_ENABLED = true;
  teamAccess.invalidateMemberAccess(OWNER, MEMBER);
  teamAccess.invalidateMemberAccess(OWNER, OTHER);
});

// ── acquisition.ts ──

test("recordAcquisition reads users/{uid} in a transaction and set-merges the record once", async () => {
  db.put("users", OWNER, { tier: "free" });
  const first = await call(recordAcquisition, {});
  assert.deepEqual(first, { stored: true, reason: "ok" });
  // The transaction's own get; its set goes through the transaction, not the ref.
  assert.deepEqual(calls, [["doc.get", `users/${OWNER}`]]);
  const stored = db.peek("users", OWNER)!;
  assert.equal(stored.tier, "free");
  const acquisition = stored.acquisition as Doc;
  assert.equal(acquisition.v, 1);
  assert.equal(typeof acquisition.recordedAt, "number");
  assert.equal(typeof acquisition.signedUpAt, "number");

  calls = [];
  const second = await call(recordAcquisition, {});
  assert.deepEqual(second, { stored: false, reason: "exists" });
  assert.deepEqual(calls, [["doc.get", `users/${OWNER}`]]);
  assert.deepEqual(db.peek("users", OWNER)!.acquisition, acquisition);
});

test("recordAcquisition creates the user document when there is none, and skips old accounts unread", async () => {
  assert.deepEqual(await call(recordAcquisition, {}), { stored: true, reason: "ok" });
  assert.equal((db.peek("users", OWNER)!.acquisition as Doc).v, 1);

  calls = [];
  createdAt = Date.now() - 400 * 24 * 60 * 60 * 1000;
  assert.deepEqual(await call(recordAcquisition, {}, OTHER), { stored: false, reason: "not_new" });
  assert.deepEqual(calls, []);
  assert.equal(db.peek("users", OTHER), undefined);
});

// ── mcp-oauth.ts ──

const putAuthRequest = (id: string) =>
  db.put("mcp_oauth_requests", id, {
    clientId: "client_1",
    clientName: "Editor",
    redirectUri: "http://127.0.0.1:5555/callback",
    codeChallenge: "challenge",
    scopes: ["checks:read"],
    state: "s1",
    resource: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });

test("approveMcpAuthorization: one user read, then one set with merge that stamps the origin", async () => {
  putAuthRequest("req1");
  const res = await call(approveMcpAuthorization, { requestId: "req1" });
  assert.equal(res.success, true);
  const users = usersCalls();
  assert.equal(users.length, 2);
  assert.deepEqual(users[0], ["doc.get", `users/${OWNER}`]);
  assert.equal(users[1][0], "doc.set");
  assert.equal(users[1][1], `users/${OWNER}`);
  const payload = users[1][2] as Doc;
  assert.deepEqual(Object.keys(payload), ["acquisitionOrigin", "mcpConnectedAt", "mcpLastClientName"]);
  assert.equal(payload.acquisitionOrigin, "mcp");
  assert.equal(payload.mcpLastClientName, "Editor");
  assert.equal(typeof payload.mcpConnectedAt, "number");
  assert.deepEqual(users[1][3], { merge: true });
  assert.equal(users[1].length, 4);
});

test("approveMcpAuthorization never replaces an origin, and keeps the other fields", async () => {
  db.put("users", OWNER, { acquisitionOrigin: "agent_signup", tier: "pro" });
  putAuthRequest("req2");
  await call(approveMcpAuthorization, { requestId: "req2" });
  const users = usersCalls();
  assert.deepEqual(users[0], ["doc.get", `users/${OWNER}`]);
  assert.deepEqual(Object.keys(users[1][2] as Doc), ["mcpConnectedAt", "mcpLastClientName"]);
  assert.deepEqual(users[1][3], { merge: true });
  const stored = db.peek("users", OWNER)!;
  assert.equal(stored.acquisitionOrigin, "agent_signup");
  assert.equal(stored.tier, "pro");
  assert.equal(stored.mcpLastClientName, "Editor");
});

test("approveMcpAuthorization: a user document without an origin gets one", async () => {
  db.put("users", OWNER, { tier: "free" });
  putAuthRequest("req3");
  await call(approveMcpAuthorization, { requestId: "req3" });
  assert.equal(db.peek("users", OWNER)!.acquisitionOrigin, "mcp");
  assert.equal(usersCalls().length, 2);
});

test("approveMcpAuthorization: a denied request touches no user document", async () => {
  putAuthRequest("req4");
  await call(approveMcpAuthorization, { requestId: "req4", approved: false });
  assert.deepEqual(usersCalls(), []);
});

// ── custom-domains.ts ──

test("custom domains kill switch: open means no user read; closed reads the actor once", async () => {
  // Open: the guard returns before the read, and the next step refuses the input.
  await assert.rejects(call(checkStatusPageDomain, {}), { code: "invalid-argument" });
  assert.deepEqual(calls, []);

  config.CUSTOM_DOMAINS_ENABLED = false;

  // No user document.
  await assert.rejects(call(checkStatusPageDomain, {}), {
    code: "failed-precondition",
    message: "Custom domains are not available yet.",
  });
  assert.deepEqual(calls, [["doc.get", `users/${OWNER}`]]);

  // A document that does not say admin: true.
  for (const doc of [{ tier: "pro" }, { admin: false }, { admin: "true" }]) {
    calls = [];
    db.put("users", OWNER, doc);
    await assert.rejects(call(checkStatusPageDomain, {}), { code: "failed-precondition" });
    assert.deepEqual(calls, [["doc.get", `users/${OWNER}`]]);
  }

  // An admin gets through to the input check.
  calls = [];
  db.put("users", OWNER, { admin: true });
  await assert.rejects(call(checkStatusPageDomain, {}), { code: "invalid-argument" });
  assert.deepEqual(calls, [["doc.get", `users/${OWNER}`]]);
});

// ── deploy-mode.ts ──

test("syncAdminStatus: a fresh cached flag is one read and no write, and no Clerk call", async () => {
  db.put("users", OWNER, { admin: true, updatedAt: Date.now() });
  assert.equal(await syncAdminStatus(OWNER), true);
  db.put("users", OTHER, { admin: false, updatedAt: Date.now() });
  assert.equal(await syncAdminStatus(OTHER), false);
  assert.deepEqual(calls, [["doc.get", `users/${OWNER}`], ["doc.get", `users/${OTHER}`]]);
  assert.equal(clerk.calls, 0);
});

test("syncAdminStatus: a stale or missing flag asks Clerk and set-merges the answer", async () => {
  clerk.metadata = { admin: true };
  db.put("users", OWNER, { admin: false, updatedAt: Date.now() - 2 * 60 * 60 * 1000, tier: "pro" });
  assert.equal(await syncAdminStatus(OWNER), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["doc.get", `users/${OWNER}`]);
  assert.deepEqual(calls[1].slice(0, 2), ["doc.set", `users/${OWNER}`]);
  const payload = calls[1][2] as Doc;
  assert.deepEqual(Object.keys(payload), ["admin", "updatedAt"]);
  assert.equal(payload.admin, true);
  assert.equal(typeof payload.updatedAt, "number");
  assert.deepEqual(calls[1][3], { merge: true });
  assert.equal(db.peek("users", OWNER)!.tier, "pro");

  // No document: the write creates it.
  calls = [];
  clerk.metadata = {};
  assert.equal(await syncAdminStatus(OTHER), false);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["doc.get", `users/${OTHER}`], ["doc.set", `users/${OTHER}`]]);
  assert.equal((calls[1][2] as Doc).admin, false);
  assert.deepEqual(calls[1][3], { merge: true });
  assert.equal(db.peek("users", OTHER)!.admin, false);
});

test("syncAdminStatus: unknown to Clerk writes admin false", async () => {
  clerk.users = "not_found";
  db.put("users", OWNER, { admin: true, updatedAt: 1 });
  assert.equal(await syncAdminStatus(OWNER), false);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["doc.get", `users/${OWNER}`], ["doc.set", `users/${OWNER}`]]);
  assert.equal((calls[1][2] as Doc).admin, false);
  assert.deepEqual(calls[1][3], { merge: true });
});

test("syncAdminStatus: when Clerk fails the stale flag answers, without a write", async () => {
  clerk.users = "error";
  db.put("users", OWNER, { admin: true, updatedAt: 1 });
  assert.equal(await syncAdminStatus(OWNER), true);
  assert.deepEqual(calls, [["doc.get", `users/${OWNER}`]]);
});

test("syncAdminStatus: Clerk fails and no flag is stored: a second read, then false", async () => {
  clerk.users = "error";
  assert.equal(await syncAdminStatus(OWNER), false);
  assert.deepEqual(calls, [["doc.get", `users/${OWNER}`], ["doc.get", `users/${OWNER}`]]);

  calls = [];
  db.put("users", OTHER, { tier: "pro" });
  assert.equal(await syncAdminStatus(OTHER), false);
  assert.deepEqual(calls, [["doc.get", `users/${OTHER}`], ["doc.get", `users/${OTHER}`]]);
  assert.equal(db.peek("users", OTHER)!.admin, undefined);
});

// ── team-access.ts ──

const asMember = (uid: string, accountId: string | null = OWNER) => ({
  auth: { uid, token: {} },
  data: accountId ? { accountId } : {},
});
const putMembership = (role: string, memberUid = MEMBER) =>
  db.put("teamMembers", teamAccess.membershipId(OWNER, memberUid), { ownerUid: OWNER, memberUid, role });
const TWO_READS = (memberUid: string) => [
  ["doc.get", `teamMembers/${OWNER}_${memberUid}`],
  ["doc.get", `users/${OWNER}`],
];

test("resolveAccount: the owner's own account costs no read", async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const own = await teamAccess.resolveAccount(asMember(OWNER, null) as any, "write");
  assert.deepEqual(own, { accountId: OWNER, actorUid: OWNER, role: "owner", isMember: false });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const named = await teamAccess.resolveAccount(asMember(OWNER, OWNER) as any, "write");
  assert.deepEqual(named, { accountId: OWNER, actorUid: OWNER, role: "owner", isMember: false });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal(await teamAccess.requireAccountOwner(asMember(OWNER, null) as any), OWNER);
  assert.deepEqual(calls, []);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await assert.rejects(teamAccess.resolveAccount({ auth: undefined, data: {} } as any), { code: "unauthenticated" });
});

test("resolveAccount: a member costs the membership read and the owner read, in that order", async () => {
  db.put("users", OWNER, { tier: "pro" });
  putMembership("editor");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ctx = await teamAccess.resolveAccount(asMember(MEMBER) as any, "write");
  assert.deepEqual(ctx, { accountId: OWNER, actorUid: MEMBER, role: "editor", isMember: true });
  assert.deepEqual(calls, TWO_READS(MEMBER));

  calls = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.equal(await teamAccess.resolveAccountId(asMember(MEMBER) as any), OWNER);
  assert.deepEqual(calls, TWO_READS(MEMBER));

  calls = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await assert.rejects(teamAccess.requireAccountOwner(asMember(MEMBER) as any), {
    code: "permission-denied",
    message: "Only the account owner can do this.",
  });
  assert.deepEqual(calls, TWO_READS(MEMBER));

  calls = [];
  putMembership("viewer");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await assert.rejects(teamAccess.resolveAccount(asMember(MEMBER) as any, "write"), {
    code: "permission-denied",
    message: "Viewers can't make changes. Ask the account owner for editor access.",
  });
  assert.deepEqual(calls, TWO_READS(MEMBER));
});

test("resolveAccount: a non-member is refused after the same two reads", async () => {
  db.put("users", OWNER, { tier: "pro" });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await assert.rejects(teamAccess.resolveAccount(asMember(OTHER) as any, "read"), {
    code: "permission-denied",
    message: "You no longer have access to this team.",
  });
  assert.deepEqual(calls, TWO_READS(OTHER));
});

test("resolveAccount: a missing owner document, or one without a Pro tier, refuses a member", async () => {
  putMembership("editor");
  const refused = { code: "permission-denied", message: "You no longer have access to this team." };
  // No owner document at all.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await assert.rejects(teamAccess.resolveAccount(asMember(MEMBER) as any, "read"), refused);
  assert.deepEqual(calls, TWO_READS(MEMBER));

  for (const doc of [{}, { tier: null }, { tier: "nano" }, { tier: 7 }, { tier: ["pro"] }]) {
    calls = [];
    db.put("users", OWNER, doc);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await assert.rejects(teamAccess.resolveAccount(asMember(MEMBER) as any, "read"), refused);
    assert.deepEqual(calls, TWO_READS(MEMBER));
  }
});

test("getMemberAccess: two reads, then cached; the owner's own key costs none", async () => {
  assert.deepEqual(await teamAccess.getMemberAccess(OWNER, OWNER), { active: true, role: null });
  assert.deepEqual(calls, []);

  db.put("users", OWNER, { tier: "pro" });
  putMembership("viewer");
  assert.deepEqual(await teamAccess.getMemberAccess(OWNER, MEMBER), { active: true, role: "viewer" });
  assert.deepEqual(calls, TWO_READS(MEMBER));
  assert.deepEqual(await teamAccess.getMemberAccess(OWNER, MEMBER), { active: true, role: "viewer" });
  assert.equal(calls.length, 2);

  // Missing owner document: inactive.
  calls = [];
  db.reset();
  putMembership("editor", OTHER);
  assert.deepEqual(await teamAccess.getMemberAccess(OWNER, OTHER), { active: false, role: null });
  assert.deepEqual(calls, TWO_READS(OTHER));
});

// ── team.ts ──

const KEY_QUERY = [
  ["collection", "apiKeys"],
  ["where", "userId", "==", OWNER],
  ["where", "createdByUid", "==", MEMBER],
  ["get"],
];

test("removeTeamMember switches off the member's keys and tokens in one batch", async () => {
  putMembership("editor");
  db.put("apiKeys", "k_member", { userId: OWNER, createdByUid: MEMBER, enabled: true, name: "mine" });
  db.put("apiKeys", "k_member2", { userId: OWNER, createdByUid: MEMBER, enabled: false });
  db.put("apiKeys", "k_owner", { userId: OWNER, enabled: true });
  db.put("apiKeys", "k_elsewhere", { userId: OTHER, createdByUid: MEMBER, enabled: true });
  db.put("apiKeys", "k_teammate", { userId: OWNER, createdByUid: OTHER, enabled: true });
  db.put("mcp_oauth_tokens", "t_member", { userId: OWNER, memberUid: MEMBER, revoked: false });
  db.put("mcp_oauth_tokens", "t_owner", { userId: OWNER, memberUid: null, revoked: false });

  assert.deepEqual(await call(team.removeTeamMember, { memberUid: MEMBER }), { success: true });

  // The membership read and delete, then the one key query. The key updates ride the batch.
  assert.deepEqual(calls, [
    ["doc.get", `teamMembers/${OWNER}_${MEMBER}`],
    ["doc.delete", `teamMembers/${OWNER}_${MEMBER}`],
    KEY_QUERY,
  ]);
  assert.deepEqual(db.peek("apiKeys", "k_member"), {
    userId: OWNER, createdByUid: MEMBER, enabled: false, name: "mine", disabledReason: "team_member_removed",
  });
  assert.deepEqual(db.peek("apiKeys", "k_member2"), {
    userId: OWNER, createdByUid: MEMBER, enabled: false, disabledReason: "team_member_removed",
  });
  assert.deepEqual(db.peek("apiKeys", "k_owner"), { userId: OWNER, enabled: true });
  assert.deepEqual(db.peek("apiKeys", "k_elsewhere"), { userId: OTHER, createdByUid: MEMBER, enabled: true });
  assert.deepEqual(db.peek("apiKeys", "k_teammate"), { userId: OWNER, createdByUid: OTHER, enabled: true });
  assert.equal(db.peek("mcp_oauth_tokens", "t_member")!.revoked, true);
  assert.equal(db.peek("mcp_oauth_tokens", "t_owner")!.revoked, false);
  assert.equal(db.peek("teamMembers", `${OWNER}_${MEMBER}`), undefined);
});

test("offboarding commits for keys alone, for tokens alone, and not at all for neither", async () => {
  let commits = 0;
  const plainBatch = firestore.batch as unknown as () => Record<string, Fn>;
  Object.assign(firestore, {
    batch: () => {
      const raw = plainBatch();
      return { ...raw, commit: async () => { commits++; return raw.commit(); } };
    },
  });
  try {
    // Keys only. leaveTeam is the member's own call.
    putMembership("editor");
    db.put("apiKeys", "k_member", { userId: OWNER, createdByUid: MEMBER, enabled: true });
    assert.deepEqual(await call(team.leaveTeam, { ownerUid: OWNER }, MEMBER), { success: true });
    assert.equal(commits, 1);
    assert.equal(db.peek("apiKeys", "k_member")!.enabled, false);
    assert.deepEqual(calls[2], KEY_QUERY);

    // Tokens only.
    putMembership("editor");
    db.put("apiKeys", "k_member", { userId: OTHER, createdByUid: MEMBER, enabled: true });
    db.put("mcp_oauth_tokens", "t_member", { userId: OWNER, memberUid: MEMBER, revoked: false });
    await call(team.removeTeamMember, { memberUid: MEMBER });
    assert.equal(commits, 2);
    assert.equal(db.peek("mcp_oauth_tokens", "t_member")!.revoked, true);
    assert.equal(db.peek("apiKeys", "k_member")!.enabled, true);

    // Neither.
    putMembership("editor");
    await call(team.removeTeamMember, { memberUid: MEMBER });
    assert.equal(commits, 2);
    assert.equal(db.peek("teamMembers", `${OWNER}_${MEMBER}`), undefined);
  } finally {
    Object.assign(firestore, { batch: plainBatch });
  }
});
