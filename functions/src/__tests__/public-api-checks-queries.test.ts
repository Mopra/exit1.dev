// The check queries behind the public API, through the real handler: which
// query runs, how often, and what the answer holds. Firestore is a recording stub.
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { firestore } from "../init";
import { publicApi } from "../public-api";
import { STATUS_SELECT_FIELDS } from "../public-api-status";

type Row = Record<string, unknown>;
const real = { collection: firestore.collection, now: Date.now };

let user = 0;
let uid: string;
let key: string;
/** The checks the stub hands out, as [document id, stored document]. */
let checks: Array<[string, Row]>;
/** Every read of `checks` that reached Firestore, as the query it was. */
let reads: string[];
/** Every write, as [collection, id, kind, payload]. */
let writes: unknown[][];

const snap = (id: string, data: Row | undefined) => ({ id, exists: !!data, data: () => data && { ...data }, get: (f: string) => data?.[f] });

const docRef = (name: string, id: string) => ({
  id,
  get: async () => {
    if (name === "checks") {
      reads.push(`doc ${id}`);
      return snap(id, checks.find(([docId]) => docId === id)?.[1]);
    }
    if (name === "users") return snap(id, { tier: "nano", tierUpdatedAt: Date.now() });
    return snap(id, undefined);
  },
  update: async (data: Row) => { writes.push([name, id, "update", data]); },
  set: async (data: Row, options?: Row) => { writes.push([name, id, "set", data, options]); },
});

const query = (name: string, ops: string[]): Record<string, unknown> => {
  const next = (op: string) => query(name, [...ops, op]);
  const limit = Number(ops.find((op) => op.startsWith("limit "))?.slice(6) ?? Infinity);
  return {
    where: (field: string, op: string, value: unknown) => next(`where ${field} ${op} ${String(value)}`),
    // A field that is not a string is FieldPath.documentId().
    orderBy: (field: unknown, dir: string) => next(`orderBy ${typeof field === "string" ? field : "__name__"} ${dir}`),
    select: (...fields: string[]) => next(`select ${fields.join(",")}`),
    limit: (max: number) => next(`limit ${max}`),
    offset: (skip: number) => next(`offset ${skip}`),
    startAfter: (...values: unknown[]) => next(`startAfter ${values.join(",")}`),
    count: () => ({
      get: async () => {
        if (name === "checks") reads.push([...ops, "count"].join(" | "));
        return { data: () => ({ count: checks.length }) };
      },
    }),
    get: async () => {
      if (name === "checks") reads.push(ops.join(" | "));
      const docs = name === "apiKeys"
        ? [snap(`key${user}`, { userId: uid, enabled: true, scopes: ["checks:read", "checks:write"] })]
        : name === "checks" ? checks.slice(0, limit).map(([id, data]) => snap(id, data)) : [];
      return { empty: docs.length === 0, docs, size: docs.length };
    },
    doc: (id: string) => docRef(name, id),
    add: async () => ({}),
  };
};

beforeEach(() => {
  user++; // Tier, total and snapshot caches are per user, and a key is remembered with its user.
  uid = `q${user}`;
  key = `ek_live_${createHash("sha256").update(`checks-queries-test-${user}`).digest("hex")}`;
  reads = [];
  writes = [];
  checks = [
    ["c1", { userId: uid, name: "One", url: "https://one.example", status: "online", orderIndex: 1, updatedAt: 1 }],
    ["c2", { userId: uid, name: "Two", url: "https://two.example", status: "online", orderIndex: 2, updatedAt: 1, id: "stored-id" }],
    ["c3", { userId: uid, name: "Three", url: "https://three.example", status: "online", updatedAt: 1 }],
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (firestore as any).collection = (name: string) => query(name, []);
});
afterEach(() => {
  firestore.collection = real.collection;
  Date.now = real.now;
});

interface Sent { status: number; body: { error?: string; data?: Row[] & Row; meta?: Row }; raw?: string; headers: Row }
async function get(path: string, params: Record<string, string> = {}): Promise<Sent> {
  const out: Sent = { status: 200, body: {}, headers: {} };
  const res: Record<string, unknown> = { getHeader: () => undefined };
  for (const name of ["setHeader", "header", "on", "end", "type"]) res[name] = () => res;
  res.set = (name: string, value: unknown) => { out.headers[name] = value; return res; };
  res.status = (code: number) => { out.status = code; return res; };
  res.json = (value: Sent["body"]) => { out.body = value; return res; };
  res.send = (value: string) => { out.raw = value; return res; };
  const headers: Record<string, string> = { "x-api-key": key };
  const header = (name: string) => headers[name.toLowerCase()];
  const req = { method: "GET", path, query: params, body: {}, headers, ip: `1.1.3.${user}`, socket: {}, get: header, header };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (publicApi as any)(req, res);
  return out;
}
// Read through a function: an assert on `reads` narrows its type for the rest of a test.
const seen = (): string[] => reads;
const cursorOf = (value: unknown) => JSON.parse(Buffer.from(String(value), "base64").toString("utf8")) as Row;
const PAGE = `where userId == ${"UID"} | orderBy orderIndex asc | orderBy __name__ asc`;
const page = () => PAGE.replace("UID", uid);

test("list: one count and one page query, and the count is asked once per user", async () => {
  const first = await get("/v1/public/checks", { limit: "2" });
  assert.equal(first.status, 200, first.body.error);
  assert.deepEqual(reads, [`where userId == ${uid} | count`, `${page()} | limit 2`]);
  assert.deepEqual(first.body.meta, {
    page: 1, limit: 2, total: 3, totalPages: 2, hasNext: true, hasPrev: false, nextCursor: first.body.meta?.nextCursor,
  });
  // The cursor names the document, also when the document stores an id of its own.
  assert.deepEqual(cursorOf(first.body.meta?.nextCursor), { orderIndex: 2, id: "c2" });
  // The answer has always shown the stored id here.
  assert.deepEqual(first.body.data?.map((c: Row) => c.id), ["c1", "stored-id"]);

  reads = [];
  await get("/v1/public/checks", { limit: "2" });
  assert.deepEqual(reads, [`${page()} | limit 2`]);
});

test("list: a status filter goes into both queries and has a total of its own", async () => {
  await get("/v1/public/checks", { limit: "2" });
  reads = [];
  await get("/v1/public/checks", { limit: "2", status: "online" });
  assert.deepEqual(reads, [
    `where userId == ${uid} | where status == online | count`,
    `${page()} | where status == online | limit 2`,
  ]);
});

test("list: page 2 without a cursor skips by offset, a cursor starts behind it and wins", async () => {
  await get("/v1/public/checks", { limit: "2", page: "2", includeTotal: "false" });
  assert.deepEqual(reads, [`${page()} | offset 2 | limit 2`]);

  reads = [];
  const cursor = Buffer.from(JSON.stringify({ orderIndex: 2, id: "c2" }), "utf8").toString("base64");
  const paged = await get("/v1/public/checks", { limit: "2", page: "2", cursor, includeTotal: "false" });
  assert.deepEqual(reads, [`${page()} | startAfter 2,c2 | limit 2`]);
  assert.deepEqual(paged.body.meta, {
    page: 2, limit: 2, total: null, totalPages: null, hasNext: true, hasPrev: true, nextCursor: paged.body.meta?.nextCursor,
  });
});

test("list: a check without an orderIndex gets 0 in the cursor", async () => {
  checks = [checks[2]];
  const { body } = await get("/v1/public/checks", { includeTotal: "false" });
  assert.deepEqual(cursorOf(body.meta?.nextCursor), { orderIndex: 0, id: "c3" });
});

test("list by folder: one ranged query, no count, stored id shown", async () => {
  for (const [, data] of checks) data.folder = "prod";
  const { status, body } = await get("/v1/public/checks", { folder: "prod", status: "online" });
  assert.equal(status, 200, body.error);
  assert.equal(reads.length, 1);
  assert.match(reads[0], new RegExp(`^where userId == ${uid} \\| where status == online \\| where folder >= prod \\| where folder < `));
  assert.equal(body.meta?.total, 3);
  assert.deepEqual(body.data?.map((c: Row) => c.id).sort(), ["c1", "c3", "stored-id"]);
});

test("status: full load with the field mask, then a delta of count plus changed checks", async () => {
  const mask = `select ${STATUS_SELECT_FIELDS.join(",")}`;
  const first = await get("/v1/public/checks/status");
  assert.equal(first.status, 200);
  assert.deepEqual(reads, [`where userId == ${uid} | ${mask}`]);

  reads = [];
  await get("/v1/public/checks/status");
  assert.deepEqual(reads, [], "inside the refresh floor the snapshot is served from memory");

  const later = real.now() + 6_000;
  Date.now = () => later;
  const second = await get("/v1/public/checks/status");
  const delta = seen();
  assert.equal(delta.length, 2);
  assert.equal(delta[0], `where userId == ${uid} | count`);
  assert.match(delta[1], new RegExp(`^where userId == ${uid} \\| where updatedAt > \\d+ \\| select name,url,`));
  assert.ok(delta[1].endsWith(mask));
  assert.equal(second.raw, first.raw);
});

test("one check: missing is 404, someone else's is 403, and the id is the document's", async () => {
  for (const path of ["", "/history", "/stats"]) {
    const missing = await get(`/v1/public/checks/nope${path}`);
    assert.deepEqual([missing.status, missing.body], [404, { error: "Not found" }]);
  }
  checks[0][1].userId = "someone-else";
  for (const path of ["", "/history", "/stats"]) {
    const foreign = await get(`/v1/public/checks/c1${path}`);
    assert.deepEqual([foreign.status, foreign.body], [403, { error: "Forbidden" }]);
  }
  reads = [];
  const own = await get("/v1/public/checks/c2");
  assert.equal(own.status, 200, own.body.error);
  assert.equal((own.body.data as Row).id, "c2");
  assert.deepEqual(reads, ["doc c2"]);
});
