import test from "node:test";
import assert from "node:assert/strict";
import { heartbeatGraceMs, heartbeatIntervalMs, heartbeatLateAt, isHeartbeatLate, nextHeartbeatLookAt } from "../heartbeat-policy";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;

/**
 * Plays pings against the rule the way the runner does: a look at each moment
 * the rule asks for, quick rechecks every 30 seconds when late, and a ping on a
 * check that is not up makes it due. Returns the status changes and the looks.
 */
function play(o: { intervalMs: number; pings: number[]; until: number; attempts?: number; quick?: boolean }) {
  const { intervalMs, until, attempts = 3, quick = true } = o;
  let status = "unknown";
  let failures: number[] = [];
  let next = 0;
  const changes: Array<[number, string]> = [];
  const looks: number[] = [];
  for (;;) {
    const wake = status === "online" ? undefined : o.pings.find((p) => p > (looks.at(-1) ?? -1));
    const now = wake !== undefined && wake < next ? wake : next;
    if (now > until) return { changes, looks };
    looks.push(now);
    const last = o.pings.filter((p) => p <= now).at(-1);
    let seen = status;
    next = nextHeartbeatLookAt(last === undefined ? null : T0 + last, intervalMs, T0 + now) - T0;
    if (last !== undefined && !isHeartbeatLate(T0 + last, intervalMs, T0 + now)) {
      seen = "online";
      failures = [];
    } else if (last !== undefined && status !== "offline") {
      failures.push(now);
      if (failures.length >= attempts || now - failures[0] > 5 * MIN) seen = "offline";
      else if (quick) next = now + 30 * SEC;
    }
    if (seen !== status) changes.push([now, (status = seen)]);
  }
}
const every = (step: number, count: number, from = 0) => Array.from({ length: count }, (_, i) => from + i * step);

test("grace: a fifth of the interval, never under 5 seconds", () => {
  assert.equal(heartbeatGraceMs(DAY), 4.8 * HOUR);
  assert.equal(heartbeatGraceMs(5 * MIN), MIN);
  assert.equal(heartbeatGraceMs(15 * SEC), 5 * SEC);
});

test("interval: in minutes, also below one, and an hour when unset", () => {
  assert.equal(heartbeatIntervalMs({ checkFrequency: 0.25 }), 15 * SEC);
  assert.equal(heartbeatIntervalMs({}), HOUR);
  assert.equal(heartbeatIntervalMs({ checkFrequency: null }), HOUR);
});

test("the look at the late moment finds the check late, one just before does not", () => {
  const lateAt = heartbeatLateAt(T0, HOUR);
  assert.equal(isHeartbeatLate(T0, HOUR, lateAt - 1), false);
  assert.equal(isHeartbeatLate(T0, HOUR, lateAt), true);
});

test("the next look is always ahead, so no look can repeat itself at once", () => {
  for (const interval of [15 * SEC, MIN, HOUR, DAY, 7 * DAY]) {
    for (const ago of [0, interval / 2, interval, interval * 1.2 - 1, interval * 1.2, interval * 9]) {
      assert.ok(nextHeartbeatLookAt(T0 - ago, interval, T0) > T0, `${interval} ${ago}`);
    }
  }
});

test("no ping on record (new, or resumed with the old ping cleared): one interval on", () => {
  assert.equal(nextHeartbeatLookAt(null, DAY, T0), T0 + DAY);
  assert.equal(nextHeartbeatLookAt(undefined, DAY, T0), T0 + DAY);
});

test("a ping stamped ahead of our clock does not push the look away", () => {
  assert.equal(nextHeartbeatLookAt(T0 + 3 * DAY, HOUR, T0), T0 + 1.2 * HOUR);
});

test("a daily job: up at its first ping, and one alert 28.8 hours after its last", () => {
  const { changes } = play({ intervalMs: DAY, pings: [2 * HOUR, 26 * HOUR], until: 5 * DAY });
  assert.deepEqual(changes, [[2 * HOUR, "online"], [54.8 * HOUR + MIN, "offline"]]);
});

test("a ping after DOWN is seen at once", () => {
  const { changes } = play({ intervalMs: DAY, pings: [0, 3 * DAY], until: 3 * DAY + HOUR });
  assert.deepEqual(changes.at(-1), [3 * DAY, "online"]);
});

test("a job that drifts later every run, or runs up to four hours late, stays up", () => {
  const drifting = every(DAY + 10 * MIN, 30);
  assert.equal(play({ intervalMs: DAY, pings: drifting, until: 29 * DAY }).changes.length, 1);
  const uneven = every(DAY, 30).map((t, i) => t + (i % 2) * 4 * HOUR);
  assert.equal(play({ intervalMs: DAY, pings: uneven, until: 29 * DAY }).changes.length, 1);
});

test("a skipped run is always seen when the job runs once per interval", () => {
  const { changes } = play({ intervalMs: HOUR, pings: [0, HOUR, 3 * HOUR], until: 3.1 * HOUR });
  assert.deepEqual(changes.map(([, s]) => s), ["online", "offline", "online"]);
});

test("a job that pings less often than its interval goes down and up once per ping, not more", () => {
  const { changes } = play({ intervalMs: 15 * MIN, pings: every(20 * MIN, 10), until: 199 * MIN });
  assert.equal(changes.length, 20, "first up, then a down and an up per ping, and the last down");
});

test("a fast pinger costs at most one look per interval", () => {
  const { looks, changes } = play({ intervalMs: HOUR, pings: every(10 * SEC, 8640), until: DAY - MIN });
  assert.equal(changes.length, 1);
  assert.ok(looks.length <= 24, `${looks.length} looks`);
});

test("two looks at most per interval and grace, so history keeps its hourly rows", () => {
  const { looks } = play({ intervalMs: DAY, pings: every(9 * HOUR, 80), until: 29 * DAY });
  for (let i = 1; i < looks.length; i++) assert.ok(looks[i] - looks[i - 1] <= 1.2 * DAY);
  assert.ok(looks.length <= 2 * (29 / 1.2) + 1, `${looks.length} looks`);
});

test("quick rechecks off: one skipped run stays quiet, a job that stops does not", () => {
  const skipped = play({ intervalMs: 10 * MIN, pings: [0, 20 * MIN + 30 * SEC], until: 25 * MIN, quick: false });
  assert.deepEqual(skipped.changes.map(([, s]) => s), ["online"]);
  const stopped = play({ intervalMs: 10 * MIN, pings: [0], until: HOUR, quick: false });
  assert.deepEqual(stopped.changes.at(-1), [22 * MIN, "offline"]);
});

test("the shortest interval: 15 seconds", () => {
  const { changes } = play({ intervalMs: 15 * SEC, pings: every(15 * SEC, 41), until: 20 * MIN });
  assert.deepEqual(changes, [[0, "online"], [10 * MIN + 80 * SEC, "offline"]]);
});
