/**
 * A ping that brings a heartbeat up is looked at right away.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from '@google-cloud/firestore';
import { MIN_WAKE_GAP_MS, wakeForPing, type WakeableHeartbeat } from '../heartbeat-wake.js';
import { CheckSchedule } from '../check-schedule.js';

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

/** A daily heartbeat, next look in 20 hours. */
const daily = (over: Partial<WakeableHeartbeat> = {}): WakeableHeartbeat => ({
  type: 'heartbeat', status: 'offline', checkFrequency: 1440, nextCheckAt: T0 + 20 * HOUR, ...over,
});
const wake = (over: Partial<WakeableHeartbeat> = {}, pingAt = T0, lastWakeAt?: number) =>
  wakeForPing(daily(over), pingAt, lastWakeAt, T0);

test('the first ping of a new check, and of a resumed one, wakes it', () => {
  assert.equal(wake({ status: 'unknown' }), T0);
  assert.equal(wake({ status: undefined }), T0);
});

test('a ping after a DOWN wakes it', () => {
  assert.equal(wake(), T0);
});

test('a ping on a check that is up changes nothing, however often it comes', () => {
  assert.equal(wake({ status: 'online' }), null);
  assert.equal(wake({ status: 'degraded' }), null);
});

test('a check that is due, or not scheduled, is not moved', () => {
  assert.equal(wake({ nextCheckAt: T0 }), null);
  assert.equal(wake({ nextCheckAt: undefined }), null);
});

test('the pause after a failed run is kept: that look sees the ping too', () => {
  assert.equal(wake({ nextCheckAt: T0 + 29_000 }), null);
});

test('paused, in maintenance, or another type: never', () => {
  assert.equal(wake({ disabled: true }), null);
  assert.equal(wake({ maintenanceMode: true }), null, 'no end time');
  assert.equal(wake({ maintenanceMode: true, maintenanceExpiresAt: T0 + 1 }), null);
  assert.equal(wake({ type: 'website' }), null);
});

test('a window that is over no longer counts, though its flag is still on', () => {
  assert.equal(wake({ maintenanceMode: true, maintenanceExpiresAt: T0 - 1 }), T0);
});

test('at boot: a ping from during a pause of ours counts, an old one does not', () => {
  assert.equal(wake({}, T0 - 5 * 60_000), T0);
  assert.equal(wake({}, T0 - 25 * HOUR), null);
});

test('a second wake inside the gap comes at its end, so no ping is lost', () => {
  assert.equal(wake({}, T0, T0 - 10_000), T0 - 10_000 + MIN_WAKE_GAP_MS);
  assert.equal(wake({}, T0, T0 - 60_000), T0);
});

/** 5 minutes of a ping per second on a DOWN check. `run` ends each run. */
async function fastPinger(run: (schedule: CheckSchedule, id: string, now: number) => void): Promise<number[]> {
  const doc = { ...daily(), userId: 'u', url: 'heartbeat://x', lastChecked: T0 - HOUR };
  const firestore = {
    collection: () => ({ where: () => ({ get: async () => ({ docs: [{ id: 'hb', data: () => doc }] }) }) }),
  } as unknown as Firestore;
  const schedule = new CheckSchedule();
  await schedule.init('vps-eu-1', firestore, { now: T0 });
  const runs: number[] = [];
  let lastWake: number | undefined;
  for (let second = 0; second < 300; second++) {
    const now = T0 + second * 1000;
    const at = wakeForPing(schedule.getCheck('hb')!, now, lastWake, now);
    if (at !== null) schedule.updateNextCheckAt('hb', (lastWake = at), now);
    for (const check of schedule.getDueChecks(now)) {
      runs.push(second);
      run(schedule, check.id, now);
    }
  }
  return runs;
}

test('in the schedule: a fast pinger on a DOWN check gets one run', async () => {
  const runs = await fastPinger((schedule, id, now) => {
    schedule.updateCheck(id, { status: 'online' });
    schedule.updateNextCheckAt(id, now + 24 * HOUR, now);
  });
  assert.deepEqual(runs, [0]);
});

test('in the schedule: runs that never bring the check up come 30 seconds apart', async () => {
  const failed = await fastPinger((schedule, id, now) => schedule.updateNextCheckAt(id, now + 30_000, now));
  assert.deepEqual(failed.slice(0, 3), [0, 30, 60]);
  const noStatus = await fastPinger((schedule, id, now) => schedule.updateNextCheckAt(id, now + 24 * HOUR, now));
  assert.deepEqual(noStatus.slice(0, 3), [0, 30, 60]);
});
