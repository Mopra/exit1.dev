import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { decideCheckOwnership } from "../check-ownership-policy";

const OWNER = "user_owner";
const OTHER = "user_other";

test("the owning account may touch its check", () => {
  const d = decideCheckOwnership({ accountId: OWNER, exists: true, data: { userId: OWNER } });
  assert.deepEqual(d, { ok: true });
});

test("a missing check is not-found", () => {
  const d = decideCheckOwnership({ accountId: OWNER, exists: false, data: undefined });
  assert.equal(d.ok, false);
  if (!d.ok) {
    assert.equal(d.code, "not-found");
    assert.equal(d.message, "Website not found");
    assert.equal(d.reason, "missing");
  }
});

test("missing wins over whatever data came along", () => {
  const d = decideCheckOwnership({ accountId: OWNER, exists: false, data: { userId: OWNER } });
  assert.equal(d.ok, false);
  if (!d.ok) assert.equal(d.reason, "missing");
});

test("a check that exists without data is not-found with its own message", () => {
  for (const data of [undefined, null]) {
    const d = decideCheckOwnership({ accountId: OWNER, exists: true, data });
    assert.equal(d.ok, false);
    if (!d.ok) {
      assert.equal(d.code, "not-found");
      assert.equal(d.message, "Website data not found");
      assert.equal(d.reason, "no-data");
    }
  }
});

test("another account's check is permission-denied", () => {
  const d = decideCheckOwnership({ accountId: OTHER, exists: true, data: { userId: OWNER } });
  assert.equal(d.ok, false);
  if (!d.ok) {
    assert.equal(d.code, "permission-denied");
    assert.equal(d.message, "Access denied");
    assert.equal(d.reason, "not-owner");
  }
});

test("a check with no userId belongs to nobody", () => {
  const d = decideCheckOwnership({ accountId: OWNER, exists: true, data: {} });
  assert.equal(d.ok, false);
  if (!d.ok) assert.equal(d.reason, "not-owner");
});

test("the match is strict: no trimming, no case folding", () => {
  for (const userId of [`${OWNER} `, OWNER.toUpperCase(), 0, null]) {
    const d = decideCheckOwnership({ accountId: OWNER, exists: true, data: { userId } });
    assert.equal(d.ok, false, `userId ${JSON.stringify(userId)} must not match`);
  }
});

test("a team member passes when given the owner's account id, not their own", () => {
  // resolveAccount hands callables the owner's uid for a member, so that is
  // the id compared here. The member's own uid does not own the check.
  const asOwnerAccount = decideCheckOwnership({ accountId: OWNER, exists: true, data: { userId: OWNER } });
  assert.equal(asOwnerAccount.ok, true);
  const asMemberUid = decideCheckOwnership({ accountId: "user_member", exists: true, data: { userId: OWNER } });
  assert.equal(asMemberUid.ok, false);
});

test("the policy module imports no Firestore, firebase-functions or init", () => {
  const compiled = readFileSync(join(__dirname, "..", "check-ownership-policy.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
  const impure = required.filter((name) => /^firebase-admin|^firebase-functions|^\.\/init$/.test(name));
  assert.deepEqual(impure, []);
});
