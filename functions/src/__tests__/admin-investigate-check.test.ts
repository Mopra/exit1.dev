// investigateCheck reads its check through the checks repository. These cover
// the paths that end before the history lookup: no check, and someone else's.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { investigateCheck } = require("../admin") as typeof import("../admin");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

beforeEach(() => {
  db.install(firestore);
  db.reset();
});

type CallableRequest = Parameters<typeof investigateCheck.run>[0];
const call = (uid: string | null, data: unknown) =>
  investigateCheck.run({ auth: uid ? { uid } : undefined, data } as unknown as CallableRequest);

const rejectsWith = (promise: Promise<unknown>, code: string, message: string) =>
  assert.rejects(promise, (err: { code?: string; message?: string }) => {
    assert.equal(err.code, code);
    assert.equal(err.message, message);
    return true;
  });

test("investigateCheck refuses a caller who is not signed in, before any read", async () => {
  await rejectsWith(call(null, { checkId: "c1" }), "unauthenticated", "Authentication required");
  assert.deepEqual(db.reads, []);
});

test("investigateCheck asks for a check id, before any read", async () => {
  await rejectsWith(call("u1", {}), "invalid-argument", "Check ID required");
  assert.deepEqual(db.reads, []);
});

test("investigateCheck says not-found for a check that does not exist, with one read", async () => {
  await rejectsWith(call("u1", { checkId: "missing" }), "not-found", "Check not found");
  assert.deepEqual(db.reads, ["checks"]);
});

test("investigateCheck refuses a check of another account, with one read", async () => {
  db.put("checks", "c1", { userId: "someone-else", name: "Theirs", url: "https://example.com" });
  await rejectsWith(call("u1", { checkId: "c1" }), "permission-denied", "Insufficient permissions");
  assert.deepEqual(db.reads, ["checks"]);
});
