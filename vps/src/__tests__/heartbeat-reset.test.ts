import test from 'node:test';
import assert from 'node:assert/strict';
import { pingWasReset } from '../heartbeat-reset.js';

// Resumed at 5000 with an interval of 3 seconds.
const resumed = { lastPingAt: null, updatedAt: 5000, checkFrequency: 0.05 };
const old = { heldAt: 1000, storedAt: 1000, pending: false };

test('resumed heartbeat: the ping from before the pause goes', () => {
  assert.equal(pingWasReset(resumed, old), true);
  assert.equal(pingWasReset(resumed, { ...old, heldAt: 1030 }), true, 'also one that was newer than the stored one');
});

test('report first, then resume: the fresh ping stays', () => {
  const fresh = { ...old, heldAt: 4990 };
  assert.equal(pingWasReset(resumed, { ...fresh, pending: true }), false, 'waiting for the 5 second flush');
  assert.equal(pingWasReset(resumed, fresh), false, 'write under way, or held back by the one minute throttle');
  assert.equal(pingWasReset({ ...resumed, lastPingAt: 4990 }, { ...fresh, storedAt: 4990 }), false, 'stored before the resume');
});

test('a real ping stays', () => {
  assert.equal(pingWasReset({ lastPingAt: 1000, updatedAt: 5000 }, old), false, 'an ordinary edit');
  assert.equal(pingWasReset(resumed, { ...old, heldAt: 5001 }), false, 'came in after the resume');
  assert.equal(pingWasReset(resumed, { ...old, pending: true }), false, 'not stored yet');
  assert.equal(pingWasReset(resumed, { ...old, storedAt: undefined }), false, 'first ping of a new check, then an edit');
  assert.equal(pingWasReset(resumed, { heldAt: undefined, storedAt: undefined, pending: false }), false);
});
