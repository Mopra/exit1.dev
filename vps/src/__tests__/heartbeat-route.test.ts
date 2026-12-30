/**
 * A valid heartbeat address must never answer 404 while a runner starts.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeUnknownPing } from '../heartbeat-route.js';
import { MAX_MISSES_PER_IP, createHeartbeatForwarder } from '../heartbeat-forward.js';

const TOKEN = 'b'.repeat(64);
const IP = '203.0.113.1';

function forwarderTo(peerStatus: () => number) {
  return createHeartbeatForwarder({
    peerUrl: 'https://peer.example',
    region: 'vps-eu-1',
    fetchImpl: (async () => new Response('{}', { status: peerStatus() })) as typeof fetch,
  });
}

test('an unknown token goes to the peer, also while our own checks load', () => {
  assert.equal(routeUnknownPing({ indexLoaded: false, mayForward: true }), 'forward');
  assert.equal(routeUnknownPing({ indexLoaded: true, mayForward: true }), 'forward');
});

test('a ping the peer passed on: come back while we load, unknown after that', () => {
  assert.equal(routeUnknownPing({ indexLoaded: false, mayForward: false }), 'not_ready');
  assert.equal(routeUnknownPing({ indexLoaded: true, mayForward: false }), 'not_found');
});

test('while we load, a ping for a check of the peer counts', async () => {
  const f = forwarderTo(() => 200);
  assert.equal((await f.forward(TOKEN, 'GET', undefined, undefined, IP, false)).status, 200);
});

test('while we load, the 404 of the peer becomes 503 and is not held against anyone', async () => {
  let peer = 404;
  const f = forwarderTo(() => peer);
  for (let i = 0; i <= MAX_MISSES_PER_IP; i++) {
    const token = i.toString(16).padStart(64, '0');
    assert.equal((await f.forward(token, 'GET', undefined, undefined, IP, false)).status, 503);
  }
  peer = 200;
  assert.equal((await f.forward('0'.repeat(64), 'GET', undefined, undefined, IP)).status, 200, 'neither the token nor the sender is blocked');
});

test('once loaded, the 404 of the peer is a 404', async () => {
  assert.equal((await forwarderTo(() => 404).forward(TOKEN, 'GET', undefined, undefined, IP, true)).status, 404);
});

test('a peer that is starting does not make us remember the token as unknown', async () => {
  let peer = 503;
  const f = forwarderTo(() => peer);
  assert.equal((await f.forward(TOKEN, 'GET', undefined, undefined, IP)).status, 502);
  peer = 200;
  assert.equal((await f.forward(TOKEN, 'GET', undefined, undefined, IP)).status, 200);
});
