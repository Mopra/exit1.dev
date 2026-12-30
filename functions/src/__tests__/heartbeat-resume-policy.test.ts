import test from "node:test";
import assert from "node:assert/strict";
import { resumedPingFields } from "../heartbeat-resume-policy";

const MINUTE = 60_000;
const NOW = 1_000 * MINUTE;
const hourly = { type: "heartbeat", checkFrequency: 60 };
const forget = { lastPingAt: null, updatedAt: NOW };

test("an overdue ping goes", () => {
  assert.deepEqual(resumedPingFields({ ...hourly, lastPingAt: NOW - 60 * MINUTE - 1 }, NOW), forget);
  assert.deepEqual(resumedPingFields({ type: "heartbeat", lastPingAt: NOW - 61 * MINUTE }, NOW), forget, "no interval stored: 60 minutes");
  assert.deepEqual(resumedPingFields({ ...hourly, lastPingAt: null }, NOW), forget, "the runner may still hold one");
});

test("a ping inside its interval stays, from before the pause or during it", () => {
  assert.deepEqual(resumedPingFields({ ...hourly, lastPingAt: NOW - 60 * MINUTE }, NOW), {});
  assert.deepEqual(resumedPingFields({ ...hourly, lastPingAt: NOW - 1 }, NOW), {});
});

test("other checks get no ping fields", () => {
  assert.deepEqual(resumedPingFields({ type: "website", checkFrequency: 5, lastPingAt: 1 }, NOW), {});
});
