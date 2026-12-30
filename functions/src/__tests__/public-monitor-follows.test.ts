import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { followLimitReached, toFollowView, type FollowIdentity } from "../public-follow-policy";

const identity: FollowIdentity = {
  checkId: "check_1",
  slug: "github",
  name: "GitHub",
  host: "github.com",
  createdAt: 1_700_000_000_000,
};

test("a follow row carries the live status and uptime", () => {
  assert.deepEqual(toFollowView(identity, { name: "GitHub", status: "online", uptime30d: 99.98 }), {
    checkId: "check_1",
    slug: "github",
    name: "GitHub",
    host: "github.com",
    status: "online",
    uptime30d: 99.98,
    createdAt: 1_700_000_000_000,
  });
});

test("a follow row without live data says unknown, never a guess", () => {
  const row = toFollowView(identity, undefined);
  assert.equal(row.status, "unknown");
  assert.equal(row.uptime30d, null);
  assert.equal(row.name, "GitHub");
});

test("the live name wins over the name pinned at follow time", () => {
  assert.equal(toFollowView(identity, { name: "GitHub.com" }).name, "GitHub.com");
});

test("a follow row never leaks fields that are not part of the contract", () => {
  const stored = { ...identity, userId: "user_1", email: "a@example.com" };
  const row = toFollowView(stored, { status: "offline" });
  assert.deepEqual(Object.keys(row).sort(), ["checkId", "createdAt", "host", "name", "slug", "status", "uptime30d"]);
});

test("the cap blocks a new follow at 200", () => {
  assert.equal(followLimitReached(199), false);
  assert.equal(followLimitReached(200), true);
  assert.equal(followLimitReached(201), true);
});

test("the policy module imports no Firestore, firebase-functions or init", () => {
  const compiled = readFileSync(join(__dirname, "..", "public-follow-policy.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
  const impure = required.filter((name) => /^firebase-admin|^firebase-functions|^\.\/init$/.test(name));
  assert.deepEqual(impure, []);
});
