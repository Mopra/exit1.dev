import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { firestore } from "../init";
import { checkIdempotency, hashRequestBody, saveIdempotency } from "../public-api-idempotency";

const real = firestore.collection;
const PATH = "/v1/public/checks";
let store: Map<string, Record<string, unknown>>;
let run = 0;
let uid: string;

beforeEach(() => {
  uid = `i${++run}`; // The in-memory cache is keyed by user and key.
  store = new Map();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (firestore as any).collection = () => ({
    doc: (id: string) => ({
      get: async () => ({ exists: store.has(id), data: () => store.get(id) }),
      create: async (data: Record<string, unknown>) => { store.set(id, data); },
      delete: async () => { store.delete(id); },
    }),
  });
});
afterEach(() => { firestore.collection = real; });

test("the hash ignores key order and nothing else", () => {
  assert.equal(hashRequestBody({ a: 1, b: { c: [1, 2], d: 2 } }), hashRequestBody({ b: { d: 2, c: [1, 2] }, a: 1 }));
  assert.notEqual(hashRequestBody({ a: [1, 2] }), hashRequestBody({ a: [2, 1] }));
  assert.notEqual(hashRequestBody({ url: "https://a.example" }), hashRequestBody({ url: "https://b.example" }));
  assert.equal(hashRequestBody(undefined), hashRequestBody(null));
});

test("the same body gets the stored answer, another body is refused", async () => {
  const a = hashRequestBody({ url: "https://a.example" });
  const b = hashRequestBody({ url: "https://b.example" });
  const error = { error: "Idempotency key already used for a different request" };
  await saveIdempotency(uid, "k", "POST", PATH, 201, { data: { id: "c1" } }, a);
  // From memory.
  assert.deepEqual(await checkIdempotency(uid, "k", "POST", PATH, a), { hit: true, statusCode: 201, body: { data: { id: "c1" } } });
  assert.deepEqual(await checkIdempotency(uid, "k", "POST", PATH, b), error);
  // From Firestore, as another instance sees it.
  store.set(`${uid}x_k`, store.get(`${uid}_k`)!);
  assert.deepEqual(await checkIdempotency(`${uid}x`, "k", "POST", PATH, b), error);
  assert.equal("hit" in (await checkIdempotency(`${uid}x`, "k", "POST", PATH, a)), true);
});

test("a record from before the body was stored still answers any body", async () => {
  store.set(`${uid}_old`, { method: "POST", path: PATH, statusCode: 201, responseBody: "{}", expiresAt: Date.now() + 60_000 });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await checkIdempotency(uid, "old", "POST", PATH, hashRequestBody({ n: i })), { hit: true, statusCode: 201, body: {} });
  }
});
