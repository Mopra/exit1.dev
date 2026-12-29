import test from "node:test";
import assert from "node:assert/strict";

import { followLimitReached, toFollowView, type FollowIdentity } from "../public-monitor-follows";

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

test("the cap blocks a new follow at 200 and never a repeat follow", () => {
  assert.equal(followLimitReached(false, 199), false);
  assert.equal(followLimitReached(false, 200), true);
  assert.equal(followLimitReached(true, 200), false);
});
