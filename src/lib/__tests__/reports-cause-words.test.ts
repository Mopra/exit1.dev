import test from "node:test";
import assert from "node:assert/strict";
import type { CauseCode, OutageFacts } from "../../api/account-report";
import type { Outage } from "../reports/model-types";
import { alertSentence, allOurs, causeTitle, commonCause, ourCause, ourShare, peerOf, peerSentence, sameCause, sawSentence } from "../reports/cause-words.ts";

const facts = (more: Partial<OutageFacts> = {}): OutageFacts => ({
  start: 1, firstFailure: null, cause: "timeout", statusCode: null, region: "vps-eu-1", peer: null, alertSent: null, ips: [], org: null, cdn: null, ...more,
});
const outage = (f?: Partial<OutageFacts>): Outage => ({ id: "a:1", checkId: "a", startMs: 1, endMs: 2, ongoing: false, ...(f ? { facts: facts(f) } : {}) });
const ERROR = { cause: "server_error", statusCode: 500 } as const;

const ALL: CauseCode[] = ["timeout", "server_error", "gateway", "origin_unreachable", "refused", "reset", "dns", "cert_expired", "cert_invalid", "not_found",
  "denied", "rate_limited", "content", "unexpected_status", "ping", "heartbeat", "unreachable", "too_slow"];

test("every code has a title and a sentence that reads well, with and without a city", () => {
  for (const cause of ALL) {
    for (const region of ["vps-eu-1", "vps-us-1", null, "us-central1"]) {
      for (const statusCode of [null, 0, -1, 418, 503]) {
        const line = sawSentence(facts({ cause, region, statusCode }))!;
        assert.match(line, /^[A-Z][^.]*( \(DNS\))?\.$/, line);
        assert.doesNotMatch(line, /null|undefined|NaN|We was|because|\(0\)|\(-1\)|vps|[–—]|--/, line);
        if (cause !== "heartbeat") assert.match(line, region === "vps-eu-1" ? /Frankfurt/ : region === "vps-us-1" ? /Boston/ : /^(We|Our) /);
      }
    }
  }
});

test("the titles", () => {
  assert.equal(causeTitle("timeout", 504), "No answer in time", "a timeout has no answer, so no status");
  assert.equal(causeTitle("server_error", 500), "Server error (500)");
  assert.equal(causeTitle("gateway", 502), "Bad gateway (502)");
  assert.equal(causeTitle("gateway", 503), "Service unavailable (503)");
  assert.equal(causeTitle("gateway", 504), "Gateway timeout (504)");
  assert.equal(causeTitle("gateway", null), "Gateway error");
  assert.equal(causeTitle("origin_unreachable", 522), "Own server not reached (522)");
  assert.equal(causeTitle("other", 500), null);
  assert.equal(causeTitle("from_the_future" as CauseCode, 500), null, "an old tab meets a new code");
  assert.equal(sawSentence(facts({ cause: "other" })), null);
});

test("the sentences", () => {
  assert.equal(sawSentence(facts()), "Frankfurt got no answer in time.");
  assert.equal(sawSentence(facts({ cause: "gateway", statusCode: 502 })), "Frankfurt got an error back: bad gateway (502).");
  assert.equal(sawSentence(facts({ cause: "refused", region: null })), "Our connection was refused.");
  assert.equal(sawSentence(facts({ cause: "origin_unreachable", statusCode: 522 })), "Frankfurt reached the service in front, but that could not reach the server behind it (522).");
});

test("a host without a route, and an answer over the limit", () => {
  assert.equal(causeTitle("unreachable", null), "No route to the host");
  assert.equal(causeTitle("too_slow", 200), "Slower than your limit", "a good status would only confuse here");
  assert.equal(sawSentence(facts({ cause: "unreachable" })), "Frankfurt could not reach the host: the network had no route to it.");
  assert.equal(sawSentence(facts({ cause: "too_slow", statusCode: 200 })), "Frankfurt got a full answer, but slower than the limit set on this monitor.");
});

test("a code this tab does not know acts like other", () => {
  const cause = "from_the_future" as CauseCode;
  assert.equal(sawSentence(facts({ cause })), null);
  assert.equal(commonCause([outage({ cause }), outage({ cause })]), undefined);
  assert.equal(sameCause([outage({ cause }), outage({ cause })]), null);
  assert.equal(commonCause([outage(ERROR), outage({ cause })]), undefined, "it counts against the others");
});

test("the second region and the alert: unknown says nothing", () => {
  const peer = (agreed: boolean, region = "vps-us-1"): OutageFacts => facts({ peer: { region, agreed, at: null } });
  assert.equal(peerSentence(peer(true)), "Boston tried too and saw it down.");
  assert.equal(peerSentence(peer(false)), "Boston got a good answer when we asked.");
  assert.equal(peerSentence(peer(true, "mars")), "Our second region tried too and saw it down.");
  assert.equal(peerSentence(facts()), null);
  assert.equal(alertSentence(facts({ alertSent: true })), "An alert was sent.");
  assert.equal(alertSentence(facts({ alertSent: false })), "No alert was delivered when it was confirmed.");
  assert.equal(alertSentence(facts()), null);
});

test("a cause for several outages needs more than half of all, also those we know nothing about", () => {
  assert.equal(commonCause([]), undefined);
  assert.equal(commonCause([outage()]), undefined);
  assert.equal(commonCause([outage(ERROR)]), "Server error (500)");
  assert.equal(commonCause([outage(ERROR), outage(ERROR), outage()]), "Mostly server error (500)");
  assert.equal(commonCause([outage(ERROR), outage()]), undefined, "half is not most");
  assert.equal(commonCause([outage(ERROR), outage({ cause: "other" })]), undefined);
  assert.equal(commonCause([outage(ERROR), outage({ cause: "server_error", statusCode: 520 })]), "Server error", "no status that is not true for all");
  assert.equal(commonCause([outage({ cause: "other" }), outage({ cause: "other" })]), undefined);
  assert.equal(sameCause([outage(ERROR), outage(ERROR), outage()]), null);
  assert.equal(sameCause([outage(ERROR), outage(ERROR)]), "Server error (500)");
});

test("a failure on our side is never confirmed by our second region", () => {
  const peer = { region: "vps-us-1", agreed: true, at: null };
  for (const cause of ["target_not_allowed", "our_error", "from_the_future"] as CauseCode[]) {
    assert.equal(peerOf(facts({ cause, peer })), null, cause);
    assert.equal(peerSentence(facts({ cause, peer })), null, cause);
    assert.equal(peerSentence(facts({ cause, peer: { ...peer, agreed: false } })), "Boston got a good answer when we asked.", "that one proves something");
  }
  assert.equal(peerOf(facts({ peer })), peer);
  assert.equal(peerOf(facts({ cause: "other", peer })), peer);
  assert.equal(peerSentence(facts({ cause: "other", peer })), "Boston's check failed too.", "true whatever the reason was");
  assert.equal(peerSentence(facts({ cause: "other", peer: { ...peer, region: "mars" } })), "Our second region's check failed too.");
  assert.equal(sawSentence(facts({ cause: "target_not_allowed" })), "We do not check this address. It is not on the public internet, or it is one of our own servers.");
  assert.equal(sawSentence(facts({ cause: "our_error" })), "Something failed inside our monitoring. It does not tell if the monitor was up.");
  assert.equal(causeTitle("target_not_allowed", 500), "We do not check this address");
  assert.equal(causeTitle("our_error", null), "Error in our monitoring");
});

test("how much of the down time was ours", () => {
  const ours = { cause: "our_error" } as const;
  assert.equal(ourCause(facts()), null);
  assert.equal(ourCause(undefined), null);
  assert.equal(allOurs([]), false);
  assert.equal(allOurs([outage(ours), outage({ cause: "target_not_allowed" })]), true);
  assert.equal(allOurs([outage(ours), outage()]), false);
  const one = (): number => 1;
  assert.equal(ourShare([], one), null);
  assert.deepEqual(ourShare([outage(ours)], one), { cause: "our_error", all: true });
  assert.equal(ourShare([outage(ours), outage({})], one), null, "half is not most");
  assert.deepEqual(ourShare([outage(ours), outage(ours), outage({})], one), { cause: "our_error", all: false });
  assert.equal(commonCause([outage({ cause: "target_not_allowed" }), outage({ cause: "target_not_allowed" }), outage()]), "Mostly an address we do not check");
});

test("a name that points to a private address is an outage like any other", () => {
  const f = facts({ cause: "target_resolves_private", peer: { region: "vps-us-1", agreed: true, at: null } });
  assert.equal(ourCause(f), null);
  assert.equal(causeTitle(f.cause, null), "Name pointed to a private address");
  assert.equal(sawSentence(f), "The name pointed to an address that is not on the public internet.");
  assert.equal(peerSentence(f), "Boston tried too and saw it down.");
});
