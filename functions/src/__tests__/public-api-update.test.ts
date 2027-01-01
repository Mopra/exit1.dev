// PATCH /v1/public/checks/:id and its toggle through the real handler. Firestore is stubbed.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { firestore } from "../init";
import { publicApi } from "../public-api";

type Row = Record<string, unknown>;
const KEY = `ek_live_${createHash("sha256").update("update-test").digest("hex")}`;
const real = { collection: firestore.collection, runTransaction: firestore.runTransaction };

let tier: string;
let user = 0;
let stored: Row;
let notices: Row[];

const snap = (id: string, data: Row | undefined, ref?: unknown) => ({ id, ref, exists: !!data, data: () => data && { ...data }, get: (f: string) => data?.[f] });
const docRef = (name: string, id: string) => ({
  id,
  get: async () => {
    if (name === "checks") return snap(id, stored, docRef(name, id));
    if (name === "users") return snap(id, { tier, tierUpdatedAt: Date.now() });
    if (name === "user_check_stats") {
      return snap(id, {
        checkCount: 1, maxOrderIndex: 0, lastCheckAddedAt: 0,
        checksAddedLastMinute: 0, checksAddedLastHour: 0, checksAddedLastDay: 0,
        lastMinuteWindowStart: 0, lastHourWindowStart: 0, lastDayWindowStart: 0, urlHashes: {},
      });
    }
    return snap(id, undefined);
  },
  update: async (data: Row) => { if (name === "checks") Object.assign(stored, data); },
  set: async () => undefined,
});

beforeEach(() => {
  tier = "free";
  notices = [];
  user++; // Tier, key and rate limit caches are per user.
  stored = { userId: `u${user}`, type: "dns", url: "acme-shop.dev", name: "Shop DNS", checkFrequency: 1, disabled: false };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fs = firestore as any;
  fs.collection = (name: string) => {
    const query = {
      where: () => query,
      limit: () => query,
      count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }),
      get: async () => {
        const docs = name === "apiKeys"
          ? [snap(`key${user}`, { userId: `u${user}`, enabled: true, scopes: ["checks:read", "checks:write"] })]
          : [];
        return { empty: docs.length === 0, docs };
      },
      doc: (id: string) => docRef(name, id),
      add: async (data: Row) => { if (name === "check_edits") notices.push(data); return {}; },
    };
    return query;
  };
  fs.runTransaction = (run: (tx: unknown) => unknown) => run({
    get: (ref: { get: () => unknown }) => ref.get(),
    getAll: (...refs: Array<{ get: () => unknown }>) => Promise.all(refs.map((ref) => ref.get())),
    update: (ref: { update: (data: Row) => unknown }, data: Row) => ref.update(data),
    set: () => undefined,
  });
});
afterEach(() => {
  firestore.collection = real.collection;
  firestore.runTransaction = real.runTransaction;
});

async function send(method: string, path: string, body: Row, extra: Record<string, string> = {}): Promise<{ status: number; body: { error?: string } }> {
  const out = { status: 200, body: {} as { error?: string } };
  const res: Record<string, unknown> = { getHeader: () => undefined };
  for (const name of ["set", "setHeader", "header", "on", "send", "end"]) res[name] = () => res;
  res.status = (code: number) => { out.status = code; return res; };
  res.json = (value: { error?: string }) => { out.body = value; return res; };
  const headers: Record<string, string> = { "x-api-key": KEY, ...extra };
  const header = (name: string) => headers[name.toLowerCase()];
  const req = { method, path, query: {}, body, headers, ip: `1.1.2.${user}`, socket: {}, get: header, header };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (publicApi as any)(req, res);
  return out;
}
const patch = (body: Row) => send("PATCH", "/v1/public/checks/c1", body);

test("free: a DNS check can be edited while its stored interval is sent back", async () => {
  const { status, body } = await patch({ name: "Renamed", checkFrequency: 1 });
  assert.equal(status, 200, body.error);
  assert.deepEqual([stored.name, stored.type, stored.checkFrequency], ["Renamed", "dns", 1]);
});

test("a changed interval must still fit the plan", async () => {
  assert.match(String((await patch({ checkFrequency: 2 })).body.error), /too short/);
  tier = "nano";
  user++;
  stored.userId = `u${user}`;
  const refused = await patch({ checkFrequency: 2 });
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /DNS check interval too short/);
  assert.equal(stored.checkFrequency, 1);
});

test("a check can't be switched to DNS here", async () => {
  Object.assign(stored, { type: "website", url: "https://acme-shop.dev", checkFrequency: 5 });
  const { status, body } = await patch({ type: "dns", url: "acme-shop.dev" });
  assert.equal(status, 400);
  assert.match(String(body.error), /can't be converted/);
  assert.equal(stored.type, "website");
});

test("free: a DNS check that is off can be switched on again", async () => {
  Object.assign(stored, { disabled: true, checkFrequency: 5 });
  const { status, body } = await send("POST", "/v1/public/checks/c1/toggle", { disabled: false });
  assert.equal(status, 200, body.error);
  assert.deepEqual([stored.disabled, stored.type, stored.checkFrequency], [false, "dns", 5]);
});

// The state an enable leaves behind, so this is also the retry of one whose notice was lost.
test("enabling a check that is enabled but never probed still tells the runner", async () => {
  stored.lastChecked = 0;
  const { status, body } = await send("POST", "/v1/public/checks/c1/toggle", { disabled: false });
  assert.equal(status, 200, body.error);
  assert.deepEqual(notices.map((n) => [n.checkId, n.action]), [["c1", "modified"]]);
});

test("enabling a check that is running tells the runner nothing", async () => {
  stored.lastChecked = 1_700_000_000_000;
  const { status, body } = await send("POST", "/v1/public/checks/c1/toggle", { disabled: false });
  assert.equal(status, 200, body.error);
  assert.deepEqual(notices, []);
});

test("switching on a check that was probed before tells the runner, and leaves it unprobed", async () => {
  Object.assign(stored, { disabled: true, checkFrequency: 5, lastChecked: 1_700_000_000_000 });
  const { status, body } = await send("POST", "/v1/public/checks/c1/toggle", { disabled: false });
  assert.equal(status, 200, body.error);
  assert.deepEqual([stored.disabled, stored.lastChecked], [false, 0]);
  assert.deepEqual(notices.map((n) => [n.checkId, n.action]), [["c1", "modified"]]);
});

test("a heartbeat keeps its ping url, and one that lost it gets it back", async () => {
  Object.assign(stored, { type: "heartbeat", url: "heartbeat://tok1", heartbeatToken: "tok1", checkFrequency: 5 });
  const { status, body } = await patch({ name: "Backup", url: "https://acme-shop.dev" });
  assert.equal(status, 200, body.error);
  assert.equal(stored.url, "heartbeat://tok1");
  user++; // The rate limit is per user.
  Object.assign(stored, { userId: `u${user}`, url: "" });
  assert.equal((await patch({ name: "Nightly" })).status, 200);
  assert.deepEqual([stored.url, stored.name], ["heartbeat://tok1", "Nightly"]);
});

test("an edit moves a check to the default region only when the plan is certain", async () => {
  const pinned = { type: "website", url: "https://acme-shop.dev", checkFrequency: 5, checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1" };
  Object.assign(stored, pinned);
  tier = ""; // Nothing on record, and no Clerk to ask: Free is a guess.
  assert.equal((await patch({ name: "Renamed" })).status, 200);
  assert.deepEqual([stored.name, stored.checkRegion, stored.checkRegionOverride], ["Renamed", "vps-us-1", "vps-us-1"]);
  tier = "free";
  user++;
  stored.userId = `u${user}`;
  assert.equal((await patch({ name: "Again" })).status, 200);
  assert.deepEqual([stored.checkRegion, stored.checkRegionOverride], ["vps-eu-1", "vps-eu-1"]);
});

test("HEAD with text or JSON rules is refused, an older check that has both can still be edited", async () => {
  const site = { type: "website", url: "https://acme-shop.dev", checkFrequency: 5, httpMethod: "GET", responseValidation: { containsText: ["ok"] } };
  Object.assign(stored, site);
  const refused = await patch({ httpMethod: "HEAD" });
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /HEAD request gets no response body/);
  assert.equal(stored.httpMethod, "GET");

  user++; // The rate limit is per user.
  Object.assign(stored, { userId: `u${user}`, httpMethod: "HEAD", responseValidation: {} });
  assert.equal((await patch({ responseValidation: { jsonPath: "$.ok" } })).status, 400);

  user++;
  Object.assign(stored, { userId: `u${user}`, responseValidation: { containsText: ["ok"] } });
  const renamed = await patch({ name: "Shop" });
  assert.equal(renamed.status, 200, renamed.body.error);
  assert.equal(stored.name, "Shop");

  user++;
  stored.userId = `u${user}`;
  assert.equal((await patch({ httpMethod: "HEAD", responseValidation: {} })).status, 200);
});

test("HEAD with rules is refused on create too", async () => {
  const { status, body } = await send("POST", "/v1/public/checks", {
    url: "https://acme-shop.dev", httpMethod: "HEAD", responseValidation: { containsText: ["ok"] },
  }, { "idempotency-key": "head-1" });
  assert.equal(status, 400);
  assert.match(String(body.error), /HEAD request gets no response body/);
});
