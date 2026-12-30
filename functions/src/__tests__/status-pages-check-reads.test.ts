// The check reads of a status page, through checks-repo: the folder query's
// paging and the read of the checks it did not return. Runs against a small
// in-memory client that counts every document handed out.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FieldPath } from "firebase-admin/firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { queryFolderChecks, readCheckDocs } = require("../status-pages") as typeof import("../status-pages");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type QueryState = { filters: Array<[string, string, unknown]>; byId: boolean; limit: number | null; after: string | null };

const store = new Map<string, Doc>();
/** One entry per query run: the cursor it started behind and the documents it returned. */
const queries: Array<{ after: string | null; folders: unknown; limit: number | null; returned: number }> = [];
/** One entry per getAll: the ids asked for. */
const getAlls: string[][] = [];

const snapshotOf = (id: string) => {
  const doc = store.get(id);
  return { id, exists: !!doc, data: () => (doc ? { ...doc } : undefined) };
};

const query = (state: QueryState): Record<string, unknown> => ({
  where: (field: string, op: string, value: unknown) => query({ ...state, filters: [...state.filters, [field, op, value]] }),
  orderBy: (field: unknown) => {
    assert.ok(field instanceof FieldPath, "the folder query orders by document id only");
    return query({ ...state, byId: true });
  },
  limit: (limit: number) => query({ ...state, limit }),
  startAfter: (...values: unknown[]) => {
    // What the real client needs for a document id order: one plain id.
    assert.equal(values.length, 1);
    assert.equal(typeof values[0], "string");
    assert.ok(!(values[0] as string).includes("/"));
    assert.ok(state.byId, "a cursor needs the document id order");
    return query({ ...state, after: values[0] as string });
  },
  get: async () => {
    let ids = [...store.keys()].filter((id) => state.filters.every(([field, op, value]) => {
      const stored = store.get(id)![field];
      if (op === "==") return stored === value;
      if (op === "in") return (value as unknown[]).includes(stored);
      throw new Error(`operator ${op} is not expected here`);
    }));
    if (state.byId) ids.sort();
    if (state.after !== null) ids = ids.filter((id) => id > state.after!);
    if (state.limit !== null) ids = ids.slice(0, state.limit);
    queries.push({
      after: state.after,
      folders: state.filters.find(([field]) => field === "folder")?.[2],
      limit: state.limit,
      returned: ids.length,
    });
    const docs = ids.map(snapshotOf);
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});

Object.assign(firestore, {
  collection: (name: string) => {
    assert.equal(name, "checks");
    return {
      doc: (id: string) => ({ id }),
      ...query({ filters: [], byId: false, limit: null, after: null }),
    };
  },
  getAll: async (...refs: Array<{ id: string }>) => {
    if (refs.length === 0) throw new Error("getAll needs at least one document");
    getAlls.push(refs.map((ref) => ref.id));
    return refs.map((ref) => snapshotOf(ref.id));
  },
});

beforeEach(() => {
  store.clear();
  queries.length = 0;
  getAlls.length = 0;
});

const id = (n: number) => `c${String(n).padStart(3, "0")}`;
const put = (n: number, doc: Doc = {}) => store.set(id(n), { userId: "u1", folder: "Prod", type: "website", ...doc });
const docsRead = () => queries.reduce((sum, q) => sum + q.returned, 0);

test("a folder with fewer checks than slots is one query and one read per check", async () => {
  for (let n = 0; n < 7; n++) put(n);
  put(100, { folder: "Other" });
  put(101, { userId: "u2" });
  const docs = await queryFolderChecks("u1", ["Prod"], [], 50);
  assert.deepEqual([...docs.keys()], [0, 1, 2, 3, 4, 5, 6].map(id));
  assert.deepEqual(queries, [{ after: null, folders: ["Prod"], limit: 50, returned: 7 }]);
});

test("a folder larger than the page stops after the first full page of usable checks", async () => {
  for (let n = 0; n < 327; n++) put(n);
  const docs = await queryFolderChecks("u1", ["Prod"], [], 50);
  assert.equal(docs.size, 50);
  assert.equal(queries.length, 1);
  assert.equal(docsRead(), 50);
});

test("the next page starts behind the last id: no check is skipped or read twice", async () => {
  // The first 60 fill no slot (domain-only or explicit), so the loop reads on.
  for (let n = 0; n < 55; n++) put(n, { type: "domain" });
  for (let n = 55; n < 120; n++) put(n);
  const explicit = [55, 56, 57, 58, 59].map(id);
  const docs = await queryFolderChecks("u1", ["Prod"], explicit, 50);
  assert.deepEqual(
    queries.map((q) => [q.after, q.returned]),
    [[null, 50], [id(49), 50], [id(99), 20]],
  );
  assert.deepEqual([...docs.keys()], Array.from({ length: 120 }, (_, n) => id(n)));
  assert.equal(docsRead(), 120);
});

test("the loop stops once enough usable checks are read, even on a full page", async () => {
  for (let n = 0; n < 10; n++) put(n, { type: "domain" });
  for (let n = 10; n < 200; n++) put(n);
  const docs = await queryFolderChecks("u1", ["Prod"], [], 50);
  // Page 1: 40 usable. Page 2: 50 more, which is enough.
  assert.deepEqual(queries.map((q) => [q.after, q.returned]), [[null, 50], [id(49), 50]]);
  assert.equal(docs.size, 100);
});

test("more than 30 folders are asked in chunks of 30, each with its own cursor", async () => {
  const folders = Array.from({ length: 31 }, (_, n) => `f${n}`);
  put(1, { folder: "f0" });
  put(2, { folder: "f30" });
  const docs = await queryFolderChecks("u1", folders, [], 50);
  assert.deepEqual([...docs.keys()], [id(1), id(2)]);
  assert.deepEqual(queries.map((q) => [(q.folders as string[]).length, q.after]), [[30, null], [1, null]]);
});

test("no slots or no usable folder means no query", async () => {
  put(1);
  assert.equal((await queryFolderChecks("u1", ["Prod"], [], 0)).size, 0);
  assert.equal((await queryFolderChecks("u1", [" Prod/"], [], 50)).size, 0);
  assert.equal(queries.length, 0);
});

test("a queried check keeps its stored fields and carries its document id", async () => {
  put(1, { name: "Site", status: "online", id: "stale" });
  const docs = await queryFolderChecks("u1", ["Prod"], [], 50);
  assert.deepEqual(docs.get(id(1)), { userId: "u1", folder: "Prod", type: "website", name: "Site", status: "online", id: id(1) });
});

test("checks the folder query returned are not read again", async () => {
  for (let n = 0; n < 5; n++) put(n);
  const prefetched = await queryFolderChecks("u1", ["Prod"], [], 50);
  const out = await readCheckDocs([...prefetched.keys()], prefetched, "u1");
  assert.equal(out.size, 5);
  assert.equal(getAlls.length, 0);
});

test("only the checks not prefetched are read, in one round trip", async () => {
  put(1);
  put(2, { folder: null });
  put(3, { folder: null });
  const prefetched = await queryFolderChecks("u1", ["Prod"], [], 50);
  const out = await readCheckDocs([id(2), id(1), id(3)], prefetched, "u1");
  assert.deepEqual(getAlls, [[id(2), id(3)]]);
  assert.deepEqual([...out.keys()].sort(), [id(1), id(2), id(3)]);
});

test("an explicit page reads each listed check once and nothing else", async () => {
  for (let n = 0; n < 4; n++) put(n);
  const out = await readCheckDocs([id(0), id(1), id(2), id(3)], null, "u1");
  assert.equal(out.size, 4);
  assert.deepEqual(getAlls, [[id(0), id(1), id(2), id(3)]]);
  assert.equal(queries.length, 0);
});

test("an empty list reads nothing", async () => {
  assert.equal((await readCheckDocs([], null, "u1")).size, 0);
  assert.equal(getAlls.length, 0);
});

test("deleted checks and checks of another account are left out", async () => {
  put(1);
  put(2, { userId: "u2", name: "Not yours" });
  const out = await readCheckDocs([id(1), id(2), id(9)], null, "u1");
  assert.deepEqual([...out.keys()], [id(1)]);
  // A prefetched doc of another account is dropped as well.
  const foreign = new Map([[id(2), { userId: "u2" }]]);
  assert.equal((await readCheckDocs([id(2)], foreign, "u1")).size, 0);
  assert.equal(getAlls.length, 1);
});

test("a read check is keyed by its document id, whatever id field it stores", async () => {
  put(1, { id: "stale", name: "Site" });
  const out = await readCheckDocs([id(1)], null, "u1");
  assert.deepEqual([...out.keys()], [id(1)]);
  assert.equal(out.get(id(1))?.name, "Site");
});
