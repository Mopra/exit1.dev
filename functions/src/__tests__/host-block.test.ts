import test from "node:test";
import assert from "node:assert/strict";

import {
  HOST_BLOCK_MAX_MS,
  HOST_BLOCK_REFUSAL_WINDOW_MS,
  HostBlockTracker,
  describeHostBlock,
  isBlockShaped,
  isPossibleHostBlock,
  type HostBlockPeerReading,
  type HostBlockReading,
} from "../host-block";

const LISTED = "212.5.51.96";
const HOST = "zen2.coolice.host";
const MIN = 60_000;

const RESET: HostBlockReading = { status: "offline", statusCode: 0, error: "read ECONNRESET" };
const REFUSED_403: HostBlockReading = { status: "offline", statusCode: 403, error: "Unexpected status code: 403" };
const OK: HostBlockReading = { status: "online", statusCode: 200 };
const CONNECT_TIMEOUT: HostBlockReading = { status: "offline", statusCode: -1, error: "CONNECT timeout after 30000ms" };
const UNREACHABLE: HostBlockReading = { status: "offline", statusCode: 0, error: "connect EHOSTUNREACH 212.5.51.96:443" };
const CONN_REFUSED: HostBlockReading = { status: "offline", statusCode: 0, error: "connect ECONNREFUSED 212.5.51.96:443" };
const peer = (r: HostBlockReading): HostBlockPeerReading => ({ ...r, reachable: true });

/** Returns a judge for one address: (check, own reading, peer reading, minute). */
function setup(address = LISTED) {
  const tracker = new HostBlockTracker();
  return (checkId: string, reading: HostBlockReading, p: HostBlockPeerReading | null, minute: number) =>
    tracker.evaluate({ checkId, address, reading, peer: p, now: 1_000_000_000 + minute * MIN });
}

test("one 403, then resets on every site of the address: none of it counts", () => {
  const judge = setup();
  assert.equal(judge("a", REFUSED_403, peer(RESET), 0), HOST);
  assert.equal(judge("b", RESET, peer(RESET), 1), HOST);
  assert.equal(judge("c", RESET, peer(REFUSED_403), 3), HOST);
  assert.equal(judge("a", RESET, peer(RESET), 5), HOST);
});

test("the 403 may come from a site the peer still reaches, or from the peer region", () => {
  const own = setup();
  assert.equal(own("a", REFUSED_403, peer(OK), 0), null, "the peer gate already handles this one");
  assert.equal(own("b", RESET, peer(RESET), 1), HOST);

  const fromPeer = setup();
  assert.equal(fromPeer("a", RESET, peer(REFUSED_403), 0), HOST);
});

test("a restart in the middle of a block: the forgotten 403 is not held against the sites", () => {
  const judge = setup();
  for (const [i, site] of ["a", "b", "c"].entries()) {
    assert.equal(judge(site, RESET, peer(RESET), i), HOST);
    assert.equal(judge(site, RESET, peer(RESET), i + 0.5), HOST);
  }
  // Only for as long as a 403 from before the restart could have counted.
  const known = HOST_BLOCK_REFUSAL_WINDOW_MS / MIN;
  assert.equal(judge("a", RESET, peer(RESET), known), HOST);
  assert.equal(judge("a", RESET, peer(RESET), known + 0.1), null);
  // Another failure is an outage from the first minute.
  const other = setup();
  assert.equal(other("a", CONNECT_TIMEOUT, peer(CONNECT_TIMEOUT), 0), null);
});

test("resets in one region only are left to the peer gate", () => {
  const judge = setup();
  judge("a", REFUSED_403, peer(OK), 0);
  assert.equal(judge("a", RESET, peer(OK), 1), null);
});

test("resets nobody confirmed (peer not asked or not reached) are not judged here", () => {
  const judge = setup();
  judge("a", REFUSED_403, peer(OK), 0);
  assert.equal(judge("a", RESET, null, 1), null);
  assert.equal(judge("a", RESET, { reachable: false, status: null, statusCode: null, error: "timeout" }, 2), null);
});

test("a real outage counts, even right after a 403", () => {
  const judge = setup();
  judge("a", REFUSED_403, peer(OK), 0);
  for (const failure of [CONNECT_TIMEOUT, UNREACHABLE, CONN_REFUSED]) {
    assert.equal(judge("a", failure, peer(failure), 1), null, String(failure.error));
    assert.equal(judge("a", failure, peer(RESET), 1), null, `${failure.error}, peer reset`);
    assert.equal(judge("a", RESET, peer(failure), 1), null, `reset, peer ${failure.error}`);
  }
});

test("a server that resets with no 403 around it counts as down", () => {
  const judge = setup();
  judge("a", OK, null, -11);
  assert.equal(judge("a", RESET, peer(RESET), 0), null);

  // An old 403 is no evidence.
  judge("a", REFUSED_403, peer(OK), 10);
  const later = 10 + HOST_BLOCK_REFUSAL_WINDOW_MS / MIN;
  assert.equal(judge("a", RESET, peer(RESET), later), HOST);
  assert.equal(judge("b", RESET, peer(RESET), later + 0.1), null);
});

test("a block that does not end becomes DOWN, per check, even while other sites work", () => {
  const judge = setup();
  const cap = HOST_BLOCK_MAX_MS / MIN;
  assert.equal(judge("a", REFUSED_403, peer(REFUSED_403), 0), HOST);
  judge("b", OK, null, 5);
  assert.equal(judge("a", REFUSED_403, peer(REFUSED_403), cap - 1), HOST);
  assert.equal(judge("a", REFUSED_403, peer(REFUSED_403), cap), null);
  assert.equal(judge("a", REFUSED_403, peer(REFUSED_403), cap + 1), null, "and stays down");
});

test("a real reading after a block starts the count over", () => {
  const judge = setup();
  judge("a", REFUSED_403, peer(RESET), 0);
  assert.equal(judge("a", OK, null, 6), null);
  assert.equal(judge("a", REFUSED_403, peer(RESET), 20), HOST);
  // The peer getting through is a real reading as well.
  judge("a", RESET, peer(OK), 30);
  assert.equal(judge("a", REFUSED_403, peer(RESET), 40), HOST);
});

test("every other address behaves as before", () => {
  for (const address of ["212.5.51.97", "198.202.211.1", "", "constructor"]) {
    const judge = setup(address);
    assert.equal(judge("a", REFUSED_403, peer(REFUSED_403), 0), null);
    assert.equal(judge("a", RESET, peer(RESET), 1), null);
    assert.equal(isPossibleHostBlock(address, RESET), false);
  }
  assert.equal(isPossibleHostBlock(undefined, RESET), false);
});

test("Check now ignores only a block shaped reading on a listed address", () => {
  assert.equal(isPossibleHostBlock(LISTED, RESET), true);
  assert.equal(isPossibleHostBlock(LISTED, REFUSED_403), true);
  for (const r of [OK, CONNECT_TIMEOUT, UNREACHABLE, CONN_REFUSED]) assert.equal(isPossibleHostBlock(LISTED, r), false);
});

test("block shape and the text the customer reads", () => {
  assert.equal(isBlockShaped({ ...RESET, error: "socket hang up" }), true);
  assert.equal(isBlockShaped({ status: "online", statusCode: 403 }), false, "a 403 the owner accepts is up");
  assert.equal(isBlockShaped({ status: "offline", statusCode: 503, error: "HTTP 503" }), false);
  assert.equal(
    describeHostBlock(HOST, RESET),
    "Probe blocked: zen2.coolice.host is refusing our monitoring servers (connection reset). Not counted as downtime.",
  );
});
