import test from "node:test";
import assert from "node:assert/strict";
import type { Query } from "firebase-admin/firestore";

import { forEachLimited, pagedDocs } from "../paged-docs";

/** A query over `total` documents that counts what it is asked to read. */
function fakeQuery(total: number, failOnRequest = Infinity) {
  const all = Array.from({ length: total }, (_, i) => ({ id: String(i).padStart(6, "0") }));
  const seen = { requests: 0, reads: 0, largest: 0 };
  const build = (size: number, from: number) => ({
    startAfter: (doc: { id: string }) => build(size, all.findIndex((d) => d.id === doc.id) + 1),
    get: async () => {
      if (++seen.requests >= failOnRequest) throw new Error("query failed");
      const docs = all.slice(from, from + size);
      seen.reads += docs.length;
      seen.largest = Math.max(seen.largest, docs.length);
      return { docs };
    },
  });
  return { query: { limit: (n: number) => build(n, 0) } as unknown as Query, seen };
}

async function collect(query: Query, size: number): Promise<string[]> {
  const ids: string[] = [];
  for await (const docs of pagedDocs(query, size)) ids.push(...docs.map((d) => d.id));
  return ids;
}

test("reaches every document past the old 10,000 limit, each read once", async () => {
  const { query, seen } = fakeQuery(12_345);
  const ids = await collect(query, 1000);
  assert.equal(new Set(ids).size, 12_345);
  assert.equal(ids.length, 12_345);
  assert.equal(seen.reads, 12_345);
  assert.equal(seen.largest, 1000);
  assert.equal(seen.requests, 13);
});

test("a total that is an exact multiple of the page size ends cleanly", async () => {
  const { query, seen } = fakeQuery(2000);
  assert.equal((await collect(query, 1000)).length, 2000);
  assert.equal(seen.requests, 3);
});

test("nothing to walk yields nothing", async () => {
  assert.deepEqual(await collect(fakeQuery(0).query, 1000), []);
});

test("a failed page throws instead of looking like the end", async () => {
  await assert.rejects(collect(fakeQuery(5000, 3).query, 1000), /query failed/);
});

test("checks added or deleted midway, the cursor itself included, cause no skip or repeat", async () => {
  let ids = Array.from({ length: 50 }, (_, i) => String(i * 2).padStart(4, "0"));
  // Like Firestore: the cursor is a position in the order, not a stored document.
  const build = (size: number, after: string) => ({
    startAfter: (doc: { id: string }) => build(size, doc.id),
    get: async () => ({ docs: ids.filter((id) => id > after).slice(0, size).map((id) => ({ id })) }),
  });
  const query = { limit: (n: number) => build(n, "") } as unknown as Query;
  const seen: string[] = [];
  for await (const docs of pagedDocs(query, 10)) {
    seen.push(...docs.map((d) => d.id));
    // 0018 is the first page's cursor, 0041 is new and still ahead.
    if (seen.length === 10) ids = [...ids.filter((id) => id !== "0018"), "0041"].sort();
  }
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(seen.length, 51);
  assert.ok(seen.includes("0041"));
});

test("a slow item holds up one slot, and no more than the limit run at once", async () => {
  let running = 0;
  let most = 0;
  let doneWhileSlow = 0;
  let slowDone = false;
  await forEachLimited(Array.from({ length: 40 }, (_, i) => i), 4, async (i) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, i === 0 ? 300 : 1));
    if (i === 0) slowDone = true;
    else if (!slowDone) doneWhileSlow++;
    running--;
  });
  assert.equal(most, 4);
  assert.equal(doneWhileSlow, 39);
});
