/**
 * Storing pings on the checks: one deleted check must not stop the others, and
 * its ping address goes.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from '@google-cloud/firestore';
import { CheckSchedule } from '../check-schedule.js';
import { flushPings } from '../heartbeat-writes.js';

function runner(pings: Record<string, number>) {
  const held = new Map(Object.entries(pings));
  const pending = new Set(held.keys());
  const errors = new Map<string, unknown>();
  const stored = new Map<string, number>();
  const tried: string[] = [];
  const gone: string[] = [];
  const flush = (during = () => {}) => flushPings(pending, {
    pingOf: (id) => held.get(id),
    store: async (id) => {
      tried.push(id);
      await Promise.resolve();
      during();
      if (errors.has(id)) throw errors.get(id);
    },
    onStored: (id, ping) => stored.set(id, ping),
    onGone: (id) => { gone.push(id); held.delete(id); },
  });
  return { held, pending, errors, stored, tried, gone, flush };
}

test('a deleted check is dropped, the others are stored', async () => {
  const r = runner({ a: 1, deleted: 2, b: 3 });
  r.errors.set('deleted', Object.assign(new Error('No document to update'), { code: 5 }));
  assert.equal((await r.flush()).failed, 0);
  assert.deepEqual([...r.stored], [['a', 1], ['b', 3]]);
  assert.deepEqual(r.gone, ['deleted']);
  assert.equal(r.pending.size, 0);
  await r.flush();
  assert.equal(r.tried.length, 3, 'one write per check, and none again');
});

test('after any other error only that check waits for the next flush', async () => {
  const r = runner({ a: 1, b: 2 });
  const down = Object.assign(new Error('unavailable'), { code: 14 });
  r.errors.set('b', down);
  assert.deepEqual(await r.flush(), { failed: 1, error: down });
  assert.deepEqual([...r.pending], ['b']);
  assert.deepEqual(r.gone, []);
  r.errors.clear();
  r.held.set('b', 9);
  await r.flush();
  assert.deepEqual([...r.stored], [['a', 1], ['b', 9]], 'the newest ping is stored');
  assert.deepEqual(r.tried, ['a', 'b', 'b']);
});

test('a ping during the write waits for the next flush, a check without a ping costs no write', async () => {
  const r = runner({ a: 1 });
  r.pending.add('empty');
  await r.flush(() => { r.held.set('a', 2); r.pending.add('a'); });
  assert.deepEqual([...r.stored], [['a', 1]]);
  assert.deepEqual([...r.pending], ['a']);
  assert.deepEqual(r.tried, ['a']);
});

/** A schedule with one heartbeat `hb`, and the checks it reported as removed. */
async function scheduleWithHeartbeat() {
  let exists = true;
  let notify = (_action: string) => {};
  const data = () => ({ type: 'heartbeat', userId: 'u', url: 'heartbeat://x', heartbeatToken: 'x', checkFrequency: 60, nextCheckAt: Date.now() + 1e6 });
  const firestore = {
    collection: () => ({
      where: () => ({ get: async () => ({ docs: [{ id: 'hb', data }] }) }),
      doc: () => ({ get: async () => ({ id: 'hb', exists, data }) }),
      onSnapshot: (cb: (snap: unknown) => void) => {
        cb({ docChanges: () => [] });
        notify = (action) => cb({ docChanges: () => [{ type: 'added', doc: { data: () => ({ checkId: 'hb', action, timestamp: 0 }) } }] });
        return () => {};
      },
    }),
  } as unknown as Firestore;
  const schedule = new CheckSchedule();
  await schedule.init('vps-eu-1', firestore);
  schedule.startRealtimeSync();
  const removed: string[] = [];
  schedule.setHeartbeatChangeCallback((action, id) => { if (action === 'removed') removed.push(id); });
  return { schedule, removed, editThenDelete: async () => { exists = false; notify('modified'); await new Promise((r) => setImmediate(r)); } };
}

test('edited and deleted before we read the edit: the ping address goes', async () => {
  const s = await scheduleWithHeartbeat();
  await s.editThenDelete();
  assert.deepEqual(s.removed, ['hb']);
  assert.equal(s.schedule.getCheck('hb'), undefined);
});

test('a check found deleted while storing its ping: the ping address goes, also when a resync dropped the check already', async () => {
  const s = await scheduleWithHeartbeat();
  s.schedule.dropDeletedCheck('hb');
  assert.ok(s.removed.includes('hb'));
  assert.equal(s.schedule.getCheck('hb'), undefined);
  s.removed.length = 0;
  s.schedule.dropDeletedCheck('hb');
  assert.deepEqual(s.removed, ['hb']);
});
