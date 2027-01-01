// The key, webhook and alert email reads and writes behind the public API,
// through the real handler: which operation runs, in which order, and what the
// answer holds. Firestore is a recording stub over a small in-memory store.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { firestore } from "../init";
import { publicApi } from "../public-api";

type Row = Record<string, unknown>;
const real = { collection: firestore.collection, now: Date.now };

const ALL_SCOPES = ["checks:read", "checks:write", "alerts:read", "alerts:write"];
const ACCOUNT = "/v1/public/account";
const EMAIL = "/v1/public/alerts/email";
const WEBHOOKS = "/v1/public/alerts/webhooks";

let run = 0;
let calls = 0;
let autoId = 0;
/** The clock every call reads. Each call moves it on, past the per-minute limits. */
let now = real.now();
let uid: string;
let key: string;
let keyHash: string;
let store: Map<string, Map<string, Row>>;
/** Every Firestore operation, in order, except the tier read on `users`. */
let ops: string[];

const coll = (name: string): Map<string, Row> => {
  let docs = store.get(name);
  if (!docs) store.set(name, (docs = new Map()));
  return docs;
};
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const record = (op: string) => { if (!op.startsWith("users/")) ops.push(op); };
// set() with merge: nested maps are merged key by key, lists are replaced.
const merged = (base: Row, patch: Row): Row => {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    const both = [out[k], v].every((x) => x && typeof x === "object" && !Array.isArray(x));
    out[k] = both ? merged(out[k] as Row, v as Row) : v;
  }
  return out;
};
const snap = (id: string, data: Row | undefined) => ({ id, exists: !!data, data: () => data && copy(data), get: (f: string) => data?.[f] });

const docRef = (name: string, id: string) => ({
  id,
  get: async () => {
    record(`${name}/${id} get`);
    const data = coll(name).get(id);
    return snap(id, name === "users" && data ? { ...data, tierUpdatedAt: now } : data);
  },
  update: async (data: Row) => {
    record(`${name}/${id} update ${JSON.stringify(data)}`);
    if (!coll(name).has(id)) throw new Error("5 NOT_FOUND: No document to update");
    Object.assign(coll(name).get(id) as Row, copy(data));
  },
  set: async (data: Row, options?: { merge?: boolean }) => {
    record(`${name}/${id} set ${JSON.stringify(data)} ${JSON.stringify(options)}`);
    coll(name).set(id, options?.merge ? merged(coll(name).get(id) ?? {}, copy(data)) : copy(data));
  },
  delete: async () => { record(`${name}/${id} delete`); coll(name).delete(id); },
});

type Filter = [field: string, value: unknown];
const query = (name: string, steps: string[], filters: Filter[], max: number): Record<string, unknown> => {
  const found = () => [...coll(name)].filter(([, data]) => filters.every(([f, v]) => data[f] === v)).slice(0, max);
  return {
    where: (field: string, op: string, value: unknown) =>
      query(name, [...steps, `where ${field} ${op} ${String(value)}`], [...filters, [field, value]], max),
    limit: (n: number) => query(name, [...steps, `limit ${n}`], filters, n),
    count: () => ({
      get: async () => { record(`${name} ${[...steps, "count"].join(" | ")}`); return { data: () => ({ count: found().length }) }; },
    }),
    get: async () => {
      record(`${name} ${[...steps, "get"].join(" | ")}`);
      const docs = found().map(([id, data]) => snap(id, data));
      return { empty: docs.length === 0, docs, size: docs.length };
    },
    doc: (id: string) => docRef(name, id),
    add: async (data: Row) => {
      const id = `new${++autoId}`;
      record(`${name} add ${JSON.stringify(data)}`);
      coll(name).set(id, copy(data));
      return docRef(name, id);
    },
  };
};

const hashOf = (secret: string) => createHash("sha256").update((process.env.API_KEY_PEPPER || "") + secret).digest("hex");
const newKey = (docId: string, doc: Row | null): string => {
  const value = `ek_live_${createHash("sha256").update(`settings-queries-${run}-${docId}`).digest("hex")}`;
  if (doc) coll("apiKeys").set(docId, { hash: hashOf(value), ...doc });
  return value;
};
const keyRead = (hash = keyHash) => `apiKeys where hash == ${hash} | limit 1 | get`;
const notified = (account = uid) => `check_edits add ${JSON.stringify({ settingsUserId: account, timestamp: now, expiresAt: new Date(now + 3_600_000) })}`;

beforeEach(() => {
  run++; // Keys, tiers and usage are remembered per key and per user.
  uid = `s${run}`;
  store = new Map();
  ops = [];
  coll("users").set(uid, { tier: "nano" });
  key = newKey(`key${run}`, { userId: uid, enabled: true, scopes: ALL_SCOPES });
  keyHash = hashOf(key);
  Date.now = () => now;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (firestore as any).collection = (name: string) => query(name, [], [], Infinity);
});
afterEach(() => {
  firestore.collection = real.collection;
  Date.now = real.now;
});

interface Sent { status: number; body: { error?: string; data?: unknown }; ops: string[] }
/** One request. `step` is how far the clock moves first: a minute clears the per-minute limits. */
async function call(method: string, path: string, body: Row = {}, credential = key, step = 61_000): Promise<Sent> {
  now += step;
  ops = [];
  const out: Sent = { status: 200, body: {}, ops: [] };
  const res: Record<string, unknown> = { getHeader: () => undefined };
  for (const name of ["setHeader", "header", "on", "end", "type", "set"]) res[name] = () => res;
  res.status = (code: number) => { out.status = code; return res; };
  res.json = (value: Sent["body"]) => { out.body = value; return res; };
  const headers: Record<string, string> = credential.startsWith("ek_at_")
    ? { authorization: `Bearer ${credential}` }
    : { "x-api-key": credential };
  const header = (name: string) => headers[name.toLowerCase()];
  const req = { method, path, query: {}, body, headers, ip: `1.2.${run}.${(calls++ % 250) + 1}`, socket: {}, get: header, header };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (publicApi as any)(req, res);
  await new Promise((resolve) => setImmediate(resolve)); // The usage write is not awaited by the handler.
  out.ops = ops;
  return out;
}
const answer = (sent: Sent) => [sent.status, sent.body];

test("key lookup: one query by hash, the document id is the principal, usage goes to that document", async () => {
  const stored = newKey("doc-id", { id: "stored-id", userId: uid, enabled: true, scopes: ALL_SCOPES });
  const first = await call("GET", EMAIL, {}, stored);
  assert.equal(first.status, 200, first.body.error);
  assert.deepEqual(first.ops, [
    keyRead(hashOf(stored)),
    `apiKeys/doc-id update ${JSON.stringify({ lastUsedAt: now, lastUsedPath: EMAIL })}`,
    `emailSettings/${uid} get`,
  ]);

  // A read inside the cache window asks nothing about the key and writes no usage.
  const second = await call("GET", EMAIL, {}, stored, 1_000);
  assert.deepEqual(second.ops, [`emailSettings/${uid} get`]);

  // A write always reads the key again, still with one query.
  const write = await call("PATCH", EMAIL, { emailFormat: "pdf" }, stored);
  assert.deepEqual(answer(write), [400, { error: "emailFormat must be 'html' or 'text'" }]);
  assert.deepEqual(write.ops, [keyRead(hashOf(stored))]);
});

test("key lookup: unknown, disabled and expired keys are refused after one query", async () => {
  const unknown = newKey("none", null);
  const miss = await call("GET", ACCOUNT, {}, unknown);
  assert.deepEqual(answer(miss), [401, { error: "Invalid API key" }]);
  assert.deepEqual(miss.ops, [keyRead(hashOf(unknown))]);
  const again = await call("GET", ACCOUNT, {}, unknown, 1_000);
  assert.deepEqual(answer(again), [401, { error: "Invalid API key" }]);
  assert.deepEqual(again.ops, [], "a miss is remembered for a while");

  const disabled = newKey("off", { userId: uid, enabled: false, scopes: ALL_SCOPES });
  const off = await call("GET", ACCOUNT, {}, disabled);
  assert.deepEqual(answer(off), [401, { error: "API key disabled" }]);
  assert.deepEqual(off.ops, [keyRead(hashOf(disabled))]);

  const expired = newKey("old", { userId: uid, enabled: true, scopes: ALL_SCOPES, expiresAt: now });
  const old = await call("GET", ACCOUNT, {}, expired);
  assert.deepEqual(answer(old), [401, { error: "API key expired" }]);
  assert.deepEqual(old.ops, [keyRead(hashOf(expired))]);

  const restricted = newKey("narrow", { userId: uid, enabled: true, scopes: ALL_SCOPES, access: { checkIds: ["c1"] } });
  const narrow = await call("GET", WEBHOOKS, {}, restricted);
  assert.equal(narrow.status, 403);
  assert.match(String(narrow.body.error), /restricted to specific checks or folders/);
});

test("an OAuth session writes its usage to the token document, never to apiKeys", async () => {
  const token = `ek_at_${createHash("sha256").update(`settings-queries-token-${run}`).digest("hex")}`;
  coll("mcp_oauth_tokens").set("tok", {
    tokenHash: hashOf(token), type: "access", userId: uid, scopes: ALL_SCOPES, clientId: "c", expiresAt: now + 3_600_000,
  });
  const sent = await call("GET", WEBHOOKS, {}, token);
  assert.deepEqual(answer(sent), [200, { data: [] }]);
  assert.deepEqual(sent.ops, [
    `mcp_oauth_tokens where tokenHash == ${hashOf(token)} | limit 1 | get`,
    `mcp_oauth_tokens/tok update ${JSON.stringify({ lastUsedAt: now })}`,
    `webhooks where userId == ${uid} | get`,
  ]);
});

test("alert email: get is one read, an update is read, merge, read", async () => {
  const none = await call("GET", EMAIL);
  assert.deepEqual(answer(none), [200, { data: null }]);
  assert.deepEqual(none.ops.slice(-1), [`emailSettings/${uid} get`]);

  const refused = await call("PATCH", EMAIL, { enabled: true });
  assert.deepEqual(answer(refused), [400, { error: "recipients is required when creating email alert settings" }]);
  assert.deepEqual(refused.ops, [keyRead(), `emailSettings/${uid} get`]);

  const created = await call("PATCH", EMAIL, { recipients: ["a@example.com"] });
  assert.deepEqual(answer(created), [200, {
    data: { enabled: true, recipients: ["a@example.com"], events: ["website_down", "website_up"], appliesTo: "all_checks", overrides: { checks: [], folders: [] }, emailFormat: "html" },
  }]);
  const firstWrite = {
    userId: uid, updatedAt: now, recipients: ["a@example.com"], events: ["website_down", "website_up"],
    enabled: true, createdAt: now, checkFilter: { mode: "all" },
  };
  assert.deepEqual(created.ops, [
    keyRead(),
    `emailSettings/${uid} get`,
    `emailSettings/${uid} set ${JSON.stringify(firstWrite)} {"merge":true}`,
    notified(),
    `emailSettings/${uid} get`,
  ]);

  // A format change on existing settings writes only that, and no checkFilter.
  const format = await call("PATCH", EMAIL, { emailFormat: "text" });
  assert.deepEqual(format.ops[2], `emailSettings/${uid} set ${JSON.stringify({ userId: uid, updatedAt: now, emailFormat: "text" })} {"merge":true}`);
  assert.deepEqual(format.body.data, { enabled: true, recipients: ["a@example.com"], events: ["website_down", "website_up"], appliesTo: "all_checks", overrides: { checks: [], folders: [] }, emailFormat: "text" });

  // Settings scoped to particular checks keep their scoping.
  coll("emailSettings").set(uid, { userId: uid, enabled: false, recipients: [], perCheck: { c1: { enabled: true } } });
  const scoped = await call("PATCH", EMAIL, { enabled: true });
  assert.deepEqual(scoped.ops[2], `emailSettings/${uid} set ${JSON.stringify({ userId: uid, updatedAt: now, enabled: true })} {"merge":true}`);

  // A document with no fields exists: it is not the "none" answer.
  coll("emailSettings").set(uid, {});
  const empty = await call("GET", EMAIL);
  assert.deepEqual(answer(empty), [200, { data: { enabled: false, recipients: [], events: [], appliesTo: "selected_checks", overrides: { checks: [], folders: [] }, emailFormat: "html", updatedAt: null } }]);
});

test("alert email: events also replace the list the app saved, which is the one the sender reads", async () => {
  coll("emailSettings").set(uid, {
    userId: uid, enabled: true, recipients: ["a@example.com"], events: ["website_down", "website_up", "ssl_error"],
    checkFilter: { mode: "all", defaultEvents: ["website_down"] },
  });
  assert.deepEqual(((await call("GET", EMAIL)).body.data as Row).events, ["website_down"], "what is sent, not the unused list");

  const changed = await call("PATCH", EMAIL, { events: ["ssl_warning"] });
  assert.deepEqual((changed.body.data as Row).events, ["ssl_warning"]);
  assert.equal((changed.body.data as Row).notice, undefined);
  assert.deepEqual(coll("emailSettings").get(uid)?.checkFilter, { mode: "all", defaultEvents: ["ssl_warning"] });

  // Selected checks only: the mode stays, and the answer says so.
  coll("emailSettings").set(uid, {
    userId: uid, enabled: true, recipients: ["a@example.com"], events: ["website_down"],
    checkFilter: { mode: "include", defaultEvents: ["website_down"] }, perCheck: { c1: { enabled: true } },
  });
  const selected = (await call("PATCH", EMAIL, { events: ["website_up"] })).body.data as Row;
  assert.equal(selected.appliesTo, "selected_checks");
  assert.match(String(selected.notice), /selected checks/);
  assert.deepEqual(selected.overrides, { checks: [{ checkId: "c1", enabled: true, events: ["website_up"], extraRecipients: [] }], folders: [] });
});

test("webhooks: one that can never deliver is refused before anything is read or saved", async () => {
  for (const url of ["https://events.pagerduty.com/v2/enqueue", "https://api.pushover.net/1/messages.json", "https://api.opsgenie.com/v2/alerts"]) {
    const sent = await call("POST", WEBHOOKS, { url, name: "x" });
    assert.equal(sent.status, 400, url);
    assert.deepEqual(sent.ops.filter((op) => !op.startsWith("apiKeys")), []);
  }
  const ops = await call("POST", WEBHOOKS, { url: "https://api.opsgenie.com/v2/alerts", name: "Ops", apiKey: "abc-1" });
  assert.equal(ops.status, 201, ops.body.error);
  assert.doesNotMatch(JSON.stringify(ops.body), /abc-1/);
  const stored = [...coll("webhooks").values()].find((w) => w.name === "Ops");
  assert.deepEqual([stored?.webhookType, stored?.headers], ["opsgenie", { Authorization: "GenieKey abc-1" }]);
});

test("DNS record events: webhooks on paid plans only, and never in an email list", async () => {
  const hook = { url: "https://example.com/h", name: "x", events: ["dns_record_changed"] };
  const paid = await call("POST", WEBHOOKS, hook);
  assert.equal(paid.status, 201, paid.body.error);
  assert.deepEqual((paid.body.data as Row).events, ["dns_record_changed"]);

  coll("emailSettings").set(uid, { userId: uid, enabled: true, recipients: ["a@example.com"], events: ["website_up"], checkFilter: { mode: "all" } });
  assert.equal((await call("PATCH", EMAIL, { events: ["dns_record_changed"] })).status, 400);
  const mixed = await call("PATCH", EMAIL, { events: ["website_down", "dns_record_changed"] });
  assert.deepEqual((mixed.body.data as Row).events, ["website_down"]);

  uid = `free${run}`;
  coll("users").set(uid, { tier: "free" });
  const freeKey = newKey(`freekey${run}`, { userId: uid, enabled: true, scopes: ALL_SCOPES });
  assert.equal((await call("POST", WEBHOOKS, hook, freeKey)).status, 403);
});

test("account: an unclaimed account sees the limits it is held to", async (t) => {
  // The gate itself asks Clerk; its rules have their own tests.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  t.mock.method(require("../agent-signup") as typeof import("../agent-signup"), "checkAgentToken", async () => ({ allowed: true, unclaimed: true }));
  const token = `ek_at_${createHash("sha256").update(`settings-queries-unclaimed-${run}`).digest("hex")}`;
  coll("users").set(uid, { tier: "free" });
  const session = { tokenHash: hashOf(token), type: "access", userId: uid, scopes: ALL_SCOPES, clientId: "c", expiresAt: now + 3_600_000 };
  coll("mcp_oauth_tokens").set("tok", { ...session, provisional: true });
  const held = (await call("GET", ACCOUNT, {}, token)).body.data as { limits: Row; claimed: boolean; upgradeUrl: unknown };
  assert.equal(held.claimed, false);
  assert.deepEqual([held.limits.maxChecks, held.limits.minCheckIntervalMinutes, held.upgradeUrl], [5, 15, null]);

  const normal = (await call("GET", ACCOUNT)).body.data as { limits: Row; claimed: boolean; upgradeUrl: unknown };
  assert.equal(normal.claimed, true);
  assert.deepEqual([normal.limits.maxChecks, normal.limits.minCheckIntervalMinutes, normal.upgradeUrl], [50, 5, "https://app.exit1.dev/billing"]);
});

test("alert email test: no settings and no recipients are refused after one read", async () => {
  const none = await call("POST", `${EMAIL}/test`);
  assert.deepEqual(answer(none), [412, { error: "No email alert settings configured. PATCH /v1/public/alerts/email first." }]);
  assert.deepEqual(none.ops.slice(-1), [`emailSettings/${uid} get`]);

  coll("emailSettings").set(uid, { userId: uid, enabled: true, recipients: [] });
  const empty = await call("POST", `${EMAIL}/test`);
  assert.deepEqual(answer(empty), [412, { error: "No recipient emails configured" }]);
  assert.deepEqual(empty.ops, [keyRead(), `emailSettings/${uid} get`]);
});

test("webhooks: list shows the document id, create is one query and one add", async () => {
  coll("webhooks").set("w-odd", { id: "stored-id", userId: uid, url: "not a url", name: "Odd" });
  coll("webhooks").set("w-other", { userId: "someone-else", url: "https://other.example/h", name: "Other" });
  const list = await call("GET", WEBHOOKS);
  assert.deepEqual(list.ops.slice(-1), [`webhooks where userId == ${uid} | get`]);
  assert.deepEqual(list.body.data, [
    { id: "w-odd", name: "Odd", url: "…", webhookType: "generic", events: [], enabled: false, createdAt: null },
  ]);

  const url = "https://hooks.slack.com/services/T/B/x";
  const created = await call("POST", WEBHOOKS, { url, name: " Slack ", secret: "s" });
  assert.equal(created.status, 201, created.body.error);
  const id = `new${autoId - 1}`; // The settings notice took the id after it.
  assert.deepEqual(created.body.data, {
    id, name: "Slack", url: "https://hooks.slack.com/…", webhookType: "slack", events: ["website_down", "website_up"], enabled: true,
  });
  const doc = {
    url, name: "Slack", userId: uid, enabled: true, events: ["website_down", "website_up"], checkFilter: { mode: "all" },
    secret: "s", headers: {}, webhookType: "slack", createdAt: now, updatedAt: now,
  };
  assert.deepEqual(created.ops, [keyRead(), `webhooks where userId == ${uid} | get`, `webhooks add ${JSON.stringify(doc)}`, notified()]);
  assert.deepEqual(coll("webhooks").get(id), doc, "no id field is stored");

  const twice = await call("POST", WEBHOOKS, { url, name: "Again" });
  assert.deepEqual(answer(twice), [409, { error: "A webhook already exists for this URL" }]);
  assert.deepEqual(twice.ops, [keyRead(), `webhooks where userId == ${uid} | get`]);

  for (let i = 0; i < 8; i++) coll("webhooks").set(`fill${i}`, { userId: uid, url: `https://fill${i}.example/h` });
  const full = await call("POST", WEBHOOKS, { url: "https://one-more.example/h", name: "More" });
  assert.deepEqual(answer(full), [409, { error: "You have reached the maximum of 10 webhooks for your plan." }]);
  assert.deepEqual(full.ops, [keyRead(), `webhooks where userId == ${uid} | get`]);
});

test("webhooks: delete and test answer 404 before 403, and only an own webhook is deleted", async () => {
  coll("webhooks").set("own", { userId: uid, url: "https://own.example/h", name: "Own", webhookType: "pushover" });
  coll("webhooks").set("foreign", { userId: "someone-else", url: "https://f.example/h", name: "F", webhookType: "pushover" });

  for (const [method, suffix] of [["DELETE", ""], ["POST", "/test"]]) {
    const missing = await call(method, `${WEBHOOKS}/nope${suffix}`);
    assert.deepEqual(answer(missing), [404, { error: "Webhook not found" }]);
    assert.deepEqual(missing.ops.filter((op) => op.startsWith("webhooks")), ["webhooks/nope get"]);

    const foreign = await call(method, `${WEBHOOKS}/foreign${suffix}`);
    assert.deepEqual(answer(foreign), [403, { error: "Forbidden" }]);
    assert.deepEqual(foreign.ops.filter((op) => op.startsWith("webhooks")), ["webhooks/foreign get"]);

    const bad = await call(method, `${WEBHOOKS}/bad id!${suffix}`);
    assert.deepEqual(answer(bad), [400, { error: "Invalid webhook ID format" }]);
    assert.deepEqual(bad.ops.filter((op) => op.startsWith("webhooks")), []);
  }

  // Pushover is answered without any delivery, so nothing leaves the process.
  const tested = await call("POST", `${WEBHOOKS}/own/test`);
  assert.equal(tested.status, 502);
  assert.match(String(tested.body.error), /^Test delivery for pushover integrations is only available from the dashboard/);
  assert.deepEqual(tested.ops.filter((op) => op.startsWith("webhooks")), ["webhooks/own get"]);

  const deleted = await call("DELETE", `${WEBHOOKS}/own`);
  assert.deepEqual(answer(deleted), [200, { data: { id: "own", deleted: true } }]);
  assert.deepEqual(deleted.ops.filter((op) => !op.startsWith("apiKeys")), ["webhooks/own get", "webhooks/own delete", notified()]);
  assert.ok(coll("webhooks").has("foreign"));
});

test("account: one webhook count and one settings read", async () => {
  coll("webhooks").set("w1", { userId: uid, url: "https://one.example/h" });
  coll("webhooks").set("w2", { userId: uid, url: "https://two.example/h" });
  coll("webhooks").set("w3", { userId: "someone-else", url: "https://three.example/h" });
  const bare = await call("GET", ACCOUNT);
  assert.equal(bare.status, 200, bare.body.error);
  assert.deepEqual(bare.ops.slice(-3), [`user_check_stats/${uid} get`, `webhooks where userId == ${uid} | count`, `emailSettings/${uid} get`]);
  const first = bare.body.data as { usage: Row; alerts: Row };
  assert.deepEqual(first.usage, { checks: 0, webhooks: 2 });
  assert.deepEqual(first.alerts, { emailConfigured: false, emailEnabled: false, webhookCount: 2 });

  coll("emailSettings").set(uid, { userId: uid, enabled: true, recipients: ["a@example.com"] });
  const set = await call("GET", ACCOUNT);
  assert.deepEqual((set.body.data as { alerts: Row }).alerts, { emailConfigured: true, emailEnabled: true, webhookCount: 2 });
});
