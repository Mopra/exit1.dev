import test from 'node:test';
import assert from 'node:assert/strict';
import { pingWasReset } from '../heartbeat-reset.js';

const resumed = { lastPingAt: null, updatedAt: 5000 };
const old = { heldAt: 1000, storedAt: 1000, pending: false };

test('resumed heartbeat: the ping from before the pause goes', () => {
  assert.equal(pingWasReset(resumed, old), true);
  assert.equal(pingWasReset(resumed, { ...old, heldAt: 1030 }), true, 'also one that was newer than the stored one');
});

test('a real ping stays', () => {
  assert.equal(pingWasReset({ lastPingAt: 1000, updatedAt: 5000 }, old), false, 'an ordinary edit');
  assert.equal(pingWasReset(resumed, { ...old, heldAt: 5001 }), false, 'came in after the resume');
  assert.equal(pingWasReset(resumed, { ...old, pending: true }), false, 'not stored yet');
  assert.equal(pingWasReset(resumed, { ...old, storedAt: undefined }), false, 'first ping of a new check, then an edit');
  assert.equal(pingWasReset(resumed, { heldAt: undefined, storedAt: undefined, pending: false }), false);
});
