import test from "node:test";
import assert from "node:assert/strict";
import { heartbeatIntervalMs } from "../heartbeat-policy";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

test("interval: in minutes, also below one, and an hour when unset", () => {
  assert.equal(heartbeatIntervalMs({ checkFrequency: 0.25 }), 15 * SEC);
  assert.equal(heartbeatIntervalMs({}), HOUR);
  assert.equal(heartbeatIntervalMs({ checkFrequency: null }), HOUR);
});
