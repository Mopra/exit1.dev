// GET /v1/public/status-pages/:id/snapshot through the real handler. Firestore
// is a small in-memory stub; the hourly uptime figures come from the page's cache doc.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { firestore } from "../init";
import { publicApi } from "../public-api";

type Row = Record<string, unknown>;
const real = { collection: firestore.collection, getAll: firestore.getAll };
let run = 0;
let calls = 0;
let uid: string;
let store: Record<string, Record<string, Row>>;
let keyDoc: Row;

const snap = (id: string, data: Row | undefined) => ({ id, exists: !!data, data: () => data && { ...data } });

beforeEach(() => {
  uid = `p${++run}`; // Keys and snapshots are remembered.
  keyDoc = { userId: uid, enabled: true, scopes: ["checks:read"] };
  store = {
    users: { [uid]: { tier: "pro", tierUpdatedAt: Date.now() } },
    status_pages: {
      [`own${run}`]: { userId: uid, name: "Acme", visibility: "private", checkIds: ["c1", "c2", "gone"] },
      [`other${run}`]: { userId: "someone-else", name: "Other", visibility: "public", checkIds: ["c1"] },
    },
    status_page_cache: {
      [`own${run}`]: { uptime: { data: [{ checkId: "c1", uptimePercentage: 99.9 }], expiresAt: Date.now() + 60_000, checkIdsKey: "c1|c2" } },
    },
    checks: {
      c1: { userId: uid, name: "Shop", url: "https://shop.example", status: "online", lastChecked: 5, folder: "Prod" },
      c2: { userId: uid, name: "Backup", type: "heartbeat", url: "heartbeat://secret-token", status: "offline", lastChecked: 6 },
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fs = firestore as any;
  fs.collection = (name: string) => ({
    where: () => ({ limit: () => ({ get: async () => ({ empty: false, docs: [snap(`key${run}`, keyDoc)] }) }) }),
    doc: (id: string) => ({ id, name, get: async () => snap(id, store[name]?.[id]), update: async () => undefined, set: async () => undefined }),
  });
  fs.getAll = async (...refs: Array<{ id: string; name: string }>) => refs.map((ref) => snap(ref.id, store[ref.name]?.[ref.id]));
});
afterEach(() => {
  firestore.collection = real.collection;
  firestore.getAll = real.getAll;
});

async function get(path: string) {
  const out = { status: 200, body: {} as { error?: string; data?: Row & { checks: Row[] } } };
  const res: Record<string, unknown> = { getHeader: () => undefined };
  for (const name of ["setHeader", "header", "on", "end", "type", "set"]) res[name] = () => res;
  res.status = (code: number) => { out.status = code; return res; };
  res.json = (value: typeof out.body) => { out.body = value; return res; };
  const headers: Record<string, string> = { "x-api-key": `ek_live_${createHash("sha256").update(`status-page-${run}`).digest("hex")}` };
  const header = (name: string) => headers[name.toLowerCase()];
  const req = { method: "GET", path, query: {}, body: {}, headers, ip: `1.4.1.${++calls}`, socket: {}, get: header, header };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (publicApi as any)(req, res);
  return out;
}

test("the owner gets the snapshot of a private page, without deleted checks or the heartbeat token", async () => {
  const { status, body } = await get(`/v1/public/status-pages/own${run}/snapshot`);
  assert.equal(status, 200, body.error);
  assert.equal(body.data!.name, "Acme");
  assert.equal(body.data!.visibility, "private");
  assert.deepEqual(body.data!.checks.map((c) => [c.checkId, c.status, c.uptimePercentage]), [["c1", "online", 99.9], ["c2", "offline", null]]);
  assert.doesNotMatch(JSON.stringify(body), /secret-token/);
});

test("another account's page is 404, also when it is public, and so is a missing one", async () => {
  for (const id of [`other${run}`, "nope"]) {
    const { status, body } = await get(`/v1/public/status-pages/${id}/snapshot`);
    assert.deepEqual([status, body], [404, { error: "Status page not found in this account" }]);
  }
});

test("a restricted key sees only the checks it may see", async () => {
  keyDoc.access = { checkIds: [], folders: ["Prod"] };
  const { status, body } = await get(`/v1/public/status-pages/own${run}/snapshot`);
  assert.equal(status, 200, body.error);
  assert.deepEqual(body.data!.checks.map((c) => c.checkId), ["c1"]);
});
