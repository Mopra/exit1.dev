import test from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_SIGNUP_LIMITS,
  attemptCounters,
  counterBinding,
  countedDomain,
  countedMailbox,
  withoutTrailingDot,
  buildSignupCeilingEmail,
  createCounters,
  decideSignupLimit,
  retryAfterSeconds,
  refusalStaysTrue,
  shouldSendCeilingNotice,
  signupNetwork,
  signupRefusal,
  signupRefusalBody,
  signupsDayCounterId,
  utcDay,
  utcHour,
  type SignupLimitLayer,
} from "../agent-signup-limit-policy";
import { SIGNUP_NOTICE_CLAIM_MS } from "../agent-signup-policy";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string): number => Date.parse(iso);

/** A store in memory, driven the way the handler drives the real one. */
class Counts {
  private readonly counts = new Map<string, number>();
  private readonly read = (id: string): number => this.counts.get(id) ?? 0;

  /** The layer that refused, "exists" for the 409 (`taken`), or null for an account made. */
  signup(now: number, ip: string, email: string, taken = false): SignupLimitLayer | "exists" | null {
    const perTry = attemptCounters({ email, ip }, now);
    const all = [...perTry, ...createCounters({ email }, now)];
    // The look before the lookup: a refusal counts nothing.
    const peek = decideSignupLimit(all, this.read, now);
    if (!peek.allowed) return peek.layer;
    const decision = decideSignupLimit(taken ? perTry : all, this.read, now);
    if (!decision.allowed) return decision.layer;
    for (const [id, count] of Object.entries(decision.counts)) this.counts.set(id, count);
    return taken ? "exists" : null;
  }

  get(id: string): number {
    return this.read(id);
  }
}

let serial = 0;
/** A caller from a network nobody has used before. */
const freshIp = (): string => {
  serial++;
  return `198.${18 + ((serial >> 8) & 1)}.${serial & 0xff}.7`;
};
/** An address nobody has used before, on its own domain. */
const freshEmail = (): string => `dev@company${++serial}.com`;

// ── Windows and Retry-After ──

test("windows are fixed UTC hours and days", () => {
  const now = at("2026-12-23T22:12:30Z");
  assert.equal(utcDay(now), "2026-12-23");
  assert.equal(utcHour(now), "2026-12-23T22");
  const byLayer = new Map(
    [...attemptCounters({ email: "a+b@site.com", ip: "192.0.2.1" }, now), ...createCounters({ email: "a+b@site.com" }, now)].map(
      (counter) => [counter.layer, counter] as const
    )
  );
  for (const layer of ["network_hour", "global_hour"] as const) {
    assert.equal(byLayer.get(layer)!.resetsAt, at("2026-12-23T23:00:00Z"));
    assert.match(byLayer.get(layer)!.id, /_2026-12-23T22$/);
  }
  for (const layer of ["repeat_hour"] as const) {
    assert.equal(byLayer.get(layer)!.resetsAt, at("2026-12-23T23:00:00Z"));
    assert.equal(byLayer.get(layer)!.onlyAfter, byLayer.get("domain")!.id);
  }
  for (const layer of ["tagged", "network_day", "lookups", "mailbox", "domain", "repeat_day", "global_day"] as const) {
    assert.equal(byLayer.get(layer)!.resetsAt, at("2026-12-24T00:00:00Z"));
    assert.match(byLayer.get(layer)!.id, /_2026-12-23$/);
  }
  assert.equal(byLayer.get("global_day")!.id, signupsDayCounterId(now));
  assert.equal(byLayer.get("global_day")!.id, "agent_signup_signups_2026-12-23");
});

test("Retry-After is the whole seconds left of the window, never less than 1", () => {
  const end = at("2026-12-23T23:00:00Z");
  assert.equal(retryAfterSeconds(end, at("2026-12-23T22:12:30Z")), 2850);
  assert.equal(retryAfterSeconds(end, end - 1), 1);
  assert.equal(retryAfterSeconds(end, end - 1001), 2);
  assert.equal(retryAfterSeconds(end, end), 1);
  assert.equal(retryAfterSeconds(end, end + 5000), 1);
});

test("a refusal says what happened, how long to wait and what to do instead", () => {
  const now = at("2026-12-23T22:12:30Z");
  const hour = signupRefusal("global_hour", at("2026-12-23T23:00:00Z"), now);
  assert.equal(hour.retryAfterSeconds, 2850);
  assert.match(hour.message, /^Agent signups are at this hour's limit for everyone\. Try again in 48 minutes\. Or have the person sign up at https:\/\/app\.exit1\.dev\/sign-up/);
  assert.match(hour.message, /connect with OAuth: add the MCP server https:\/\/app\.exit1\.dev\/mcp\/v1 to your client and sign in\.$/);

  const day = signupRefusal("global_day", at("2026-12-24T00:00:00Z"), at("2026-12-23T09:00:00Z"));
  assert.equal(day.retryAfterSeconds, 15 * 3600);
  assert.match(day.message, /today's limit for everyone\. Try again in 15 hours\./);
  assert.match(signupRefusal("network_hour", now + 30_000, now).message, /Try again in 1 minute\./);

  assert.deepEqual(signupRefusalBody(hour), {
    error: "temporarily_unavailable",
    error_description: hour.message,
    retry_after: 2850,
  });
  // No dash is used as punctuation in anything an agent or the owner reads.
  const layers: SignupLimitLayer[] = ["tagged", "network_hour", "network_day", "lookups", "mailbox", "domain", "repeat_hour", "repeat_day", "global_hour", "global_day"];
  for (const layer of layers) assert.doesNotMatch(signupRefusal(layer, now + HOUR, now).message, /[\u2013\u2014]| - |--/);
  assert.doesNotMatch(buildSignupCeilingEmail("2026-12-23").text, /[\u2013\u2014]| - |--/);
});

// ── Under, at and over a limit ──

test("a counter lets through exactly its maximum and refuses the next, counting nothing", () => {
  const now = at("2026-12-23T10:00:00Z");
  const counters = createCounters({ email: "jane@site.com" }, now);
  const hourId = counters.find((c) => c.layer === "global_hour")!.id;
  const stored = new Map<string, number>();
  const read = (id: string) => stored.get(id) ?? 0;

  // Under the limit: everything goes up by one. The two repeat counters do not
  // apply, as this is the domain's first account today.
  const first = decideSignupLimit(counters, read, now);
  assert.ok(first.allowed);
  assert.deepEqual(Object.values(first.counts), [1, 1, 1, 1]);
  assert.equal(Object.keys(first.counts).some((id) => id.includes("repeats")), false);

  // At the limit: the last place is given out.
  stored.set(hourId, AGENT_SIGNUP_LIMITS.globalPerHour - 1);
  const last = decideSignupLimit(counters, read, now);
  assert.ok(last.allowed);
  assert.equal(last.counts[hourId], AGENT_SIGNUP_LIMITS.globalPerHour);

  // Over it: refused, and the refusal carries no counts to store.
  stored.set(hourId, AGENT_SIGNUP_LIMITS.globalPerHour);
  const over = decideSignupLimit(counters, read, now);
  assert.equal(over.allowed, false);
  assert.ok(!over.allowed && over.layer === "global_hour" && over.retryAfterSeconds === 3600);
  assert.equal("counts" in over, false);
});

test("when more than one window is full, the answer is the one that opens last", () => {
  const now = at("2026-12-23T05:50:00Z");
  const counters = [...attemptCounters({ email: "jane@site.com", ip: "192.0.2.1" }, now), ...createCounters({ email: "jane@site.com" }, now)];
  const full = (layers: SignupLimitLayer[]) => (id: string) => {
    const counter = counters.find((c) => c.id === id)!;
    return layers.includes(counter.layer) ? counter.max : 0;
  };
  const answer = (layers: SignupLimitLayer[]) => {
    const decision = decideSignupLimit(counters, full(layers), now);
    return decision.allowed ? null : [decision.layer, decision.retryAfterSeconds];
  };
  // Ten minutes would open the hour, and the day would still say no.
  assert.deepEqual(answer(["global_hour"]), ["global_hour", 600]);
  assert.deepEqual(answer(["global_hour", "global_day"]), ["global_day", 65400]);
  assert.deepEqual(answer(["network_hour", "network_day"]), ["network_day", 65400]);
  assert.deepEqual(answer(["network_hour", "global_day"]), ["global_day", 65400]);
  // Two that open together: the one listed first speaks.
  assert.deepEqual(answer(["global_day", "mailbox"]), ["mailbox", 65400]);
  assert.deepEqual(answer(["global_hour", "network_hour"]), ["network_hour", 600]);
  assert.equal(answer([]), null);
});

test("accounts on a domain that already has one today are repeats, and repeats have fewer places", () => {
  const now = at("2026-12-23T10:00:00Z");
  const counters = createCounters({ email: "jane@gmail.com" }, now);
  const domainId = counters.find((c) => c.layer === "domain")!.id;
  const repeatHourId = counters.find((c) => c.layer === "repeat_hour")!.id;
  const stored = new Map<string, number>();
  const decide = () => decideSignupLimit(counters, (id) => stored.get(id) ?? 0, now);

  // The domain's first account today: the repeat counters are full and do not matter.
  stored.set(repeatHourId, AGENT_SIGNUP_LIMITS.repeatPerHour);
  const first = decide();
  assert.ok(first.allowed);
  assert.equal(repeatHourId in first.counts, false);

  // Its second: now they do.
  stored.set(domainId, 1);
  const second = decide();
  assert.ok(!second.allowed && second.layer === "repeat_hour");
  stored.set(repeatHourId, AGENT_SIGNUP_LIMITS.repeatPerHour - 1);
  const third = decide();
  assert.ok(third.allowed);
  assert.equal(third.counts[repeatHourId], AGENT_SIGNUP_LIMITS.repeatPerHour);

  // The reserve: what repeats can't take is left for first accounts.
  assert.equal(AGENT_SIGNUP_LIMITS.globalPerHour - AGENT_SIGNUP_LIMITS.repeatPerHour, 2);
  assert.equal(AGENT_SIGNUP_LIMITS.globalPerDay - AGENT_SIGNUP_LIMITS.repeatPerDay, 4);
});

test("the domain that counts is the registrable one, lowercased, without a trailing dot", () => {
  assert.equal(countedDomain("a@s1.evil.io"), "evil.io");
  assert.equal(countedDomain("a@s2.mail.evil.io"), "evil.io");
  assert.equal(countedDomain("a@mail.site.co.uk"), "site.co.uk");
  assert.equal(countedDomain("a@other.co.uk"), "other.co.uk");
  assert.equal(countedDomain("a@loja.empresa.com.br"), "empresa.com.br");
  assert.equal(countedDomain("Jane@Outlook.COM."), "outlook.com");
  assert.equal(countedDomain("a@googlemail.com"), "gmail.com");
  // A host the Public Suffix List can't place counts as itself.
  assert.equal(countedDomain("a@b/c.de"), "b/c.de");
  assert.equal(countedDomain("a@[192.0.2.1]"), "[192.0.2.1]");

  assert.equal(withoutTrailingDot("jane@outlook.com."), "jane@outlook.com");
  assert.equal(withoutTrailingDot("jane@outlook.com.."), "jane@outlook.com");
  assert.equal(withoutTrailingDot("jane@outlook.com"), "jane@outlook.com");
  assert.equal(countedMailbox("J.Ane+x@GoogleMail.com."), "jane@gmail.com");
  assert.equal(countedMailbox("jane+x@outlook.com."), countedMailbox("jane@outlook.com"));

  const now = at("2026-12-23T10:00:00Z");
  const idOf = (layer: SignupLimitLayer, email: string) =>
    [...attemptCounters({ email, ip: "192.0.2.1" }, now), ...createCounters({ email }, now)].find((c) => c.layer === layer)!.id;
  assert.equal(idOf("domain", "a@s1.evil.io"), idOf("domain", "b@s2.evil.io"));
  assert.equal(idOf("tagged", "a+x@s1.evil.io"), idOf("tagged", "b+y@s2.evil.io"));
  assert.equal(idOf("tagged", "a+x@googlemail.com"), idOf("tagged", "b+y@gmail.com"));
  assert.equal(idOf("mailbox", "jane@outlook.com."), idOf("mailbox", "jane@outlook.com"));
  assert.notEqual(idOf("domain", "a@one.co.uk"), idOf("domain", "a@two.co.uk"));
});

test("a stored count that is missing or broken counts as zero", () => {
  const now = at("2026-12-23T10:00:00Z");
  const counters = createCounters({ email: "jane@site.com" }, now);
  for (const broken of [NaN, -3, undefined as unknown as number]) {
    const decision = decideSignupLimit(counters, () => broken, now);
    assert.ok(decision.allowed);
    assert.deepEqual(Object.values(decision.counts), [1, 1, 1, 1]);
  }
});

test("the hour opens again on the hour, and the day at midnight UTC", () => {
  const store = new Counts();
  const start = at("2026-12-23T22:50:00Z");
  for (let i = 0; i < AGENT_SIGNUP_LIMITS.globalPerHour; i++) assert.equal(store.signup(start + i * MIN, freshIp(), freshEmail()), null);
  assert.equal(store.signup(at("2026-12-23T22:59:59Z"), freshIp(), freshEmail()), "global_hour");
  assert.equal(store.signup(at("2026-12-23T23:00:00Z"), freshIp(), freshEmail()), null);

  // A clean day, filled hour by hour.
  const day = new Counts();
  const morning = at("2026-12-24T00:00:00Z");
  let made = 0;
  for (let hour = 0; made < AGENT_SIGNUP_LIMITS.globalPerDay; hour++) {
    for (let i = 0; i < AGENT_SIGNUP_LIMITS.globalPerHour && made < AGENT_SIGNUP_LIMITS.globalPerDay; i++, made++) {
      assert.equal(day.signup(morning + hour * HOUR + i * MIN, freshIp(), freshEmail()), null);
    }
  }
  assert.equal(day.signup(at("2026-12-24T12:00:00Z"), freshIp(), freshEmail()), "global_day");
  assert.equal(day.signup(at("2026-12-24T23:59:59Z"), freshIp(), freshEmail()), "global_day");
  assert.equal(day.signup(at("2026-12-25T00:00:00Z"), freshIp(), freshEmail()), null);
});

// ── Networks ──

test("IPv4 callers are grouped by /24", () => {
  assert.equal(signupNetwork("203.0.113.7"), "203.0.113.0/24");
  assert.equal(signupNetwork(" 203.0.113.254 "), "203.0.113.0/24");
  assert.notEqual(signupNetwork("203.0.113.7"), signupNetwork("203.0.114.7"));
  // IPv4 written as IPv6 is the same network.
  assert.equal(signupNetwork("::ffff:203.0.113.9"), "203.0.113.0/24");
  assert.equal(signupNetwork("::FFFF:cb00:7109"), "203.0.113.0/24");
  // A port left on by a proxy is not part of the address.
  assert.equal(signupNetwork("203.0.113.7:4711"), "203.0.113.0/24");
  assert.equal(signupNetwork("[2001:db8:12:3400::1]:4711"), "2001:db8:12:3400::/64");
});

test("IPv6 callers are grouped by /64, however the address is written", () => {
  assert.equal(signupNetwork("2001:db8:12:3400:1:2:3:4"), "2001:db8:12:3400::/64");
  assert.equal(signupNetwork("2001:DB8:12:3400::1"), "2001:db8:12:3400::/64");
  assert.equal(signupNetwork("[2001:db8:12:3400:ffff:ffff:ffff:ffff]"), "2001:db8:12:3400::/64");
  assert.equal(signupNetwork("2001:0db8:0012:3400::9"), "2001:db8:12:3400::/64");
  assert.equal(signupNetwork("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(signupNetwork("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.notEqual(signupNetwork("2001:db8:12:3400::1"), signupNetwork("2001:db8:12:3401::1"));
});

test("text that is no address is its own group", () => {
  assert.equal(signupNetwork("unknown"), "unknown");
  assert.equal(signupNetwork(""), "unknown");
  assert.equal(signupNetwork("999.1.1.1"), "999.1.1.1");
  assert.equal(signupNetwork("1:2:3"), "1:2:3");
  assert.equal(signupNetwork("1::2::3"), "1::2::3");
  assert.equal(signupNetwork("12345::1"), "12345::1");
});

test("one network gets 3 tries an hour and 5 a day, and a try that finds an account counts", () => {
  const store = new Counts();
  const now = at("2026-12-23T10:00:00Z");
  for (let host = 1; host <= 2; host++) assert.equal(store.signup(now, `203.0.113.${host}`, freshEmail()), null);
  assert.equal(store.signup(now, "203.0.113.3", freshEmail(), true), "exists");
  assert.equal(store.signup(now, "203.0.113.4", freshEmail()), "network_hour");
  assert.equal(store.signup(now, "203.0.114.4", freshEmail()), null);

  for (let host = 1; host <= 2; host++) assert.equal(store.signup(now + HOUR, `203.0.113.${host}`, freshEmail()), null);
  assert.equal(store.signup(now + 2 * HOUR, "203.0.113.1", freshEmail()), "network_day");
  assert.equal(store.signup(now + DAY, "203.0.113.1", freshEmail()), null);

  const v6 = new Counts();
  for (let host = 1; host <= 3; host++) assert.equal(v6.signup(now, `2001:db8:1:2::${host}`, freshEmail()), null);
  assert.equal(v6.signup(now, "2001:db8:1:2:aaaa::1", freshEmail()), "network_hour");
  assert.equal(v6.signup(now, "2001:db8:1:3::1", freshEmail()), null);
});

test("no address, mailbox or network is readable in a counter id", () => {
  const now = at("2026-12-23T10:00:00Z");
  const ids = [
    ...attemptCounters({ email: "jane.doe+x@gmail.com", ip: "203.0.113.7" }, now),
    ...createCounters({ email: "jane.doe+x@gmail.com" }, now),
  ].map((counter) => counter.id);
  for (const id of ids) {
    assert.doesNotMatch(id, /jane|gmail|203\.0|\//);
  }
  // googlemail.com is Gmail, so both spend the same places.
  const domainId = (email: string) => createCounters({ email }, now).find((c) => c.layer === "domain")!.id;
  assert.equal(domainId("a@googlemail.com"), domainId("b@gmail.com"));
  // The domain is hashed too, whatever it looks like.
  assert.match(domainId("a@site.com"), /^agent_signup_domain_[0-9a-f]{24}_2026-12-23$/);
  assert.match(domainId("a@b/c.de"), /^agent_signup_domain_[0-9a-f]{24}_2026-12-23$/);
});

// ── Mailboxes and tags ──

test("tagged and dotted copies of one inbox share its 2 places a day", () => {
  const store = new Counts();
  const now = at("2026-12-23T10:00:00Z");
  assert.equal(store.signup(now, freshIp(), "jane@gmail.com"), null);
  assert.equal(store.signup(now, freshIp(), "j.a.n.e+work@googlemail.com"), null);
  assert.equal(store.signup(now, freshIp(), "ja.ne@gmail.com"), "mailbox");
  // Dots are a Gmail rule only: elsewhere they are different inboxes.
  assert.equal(store.signup(now, freshIp(), "j.ane@outlook.com"), null);
  assert.equal(store.signup(now, freshIp(), "jane@outlook.com"), null);
  assert.equal(store.signup(now + DAY, freshIp(), "jane@gmail.com"), null);
});

test("plus tags get 3 places a day per domain, and an untagged address is not held to them", () => {
  const store = new Counts();
  const now = at("2026-12-23T10:00:00Z");
  for (const name of ["ann", "bob", "cat"]) assert.equal(store.signup(now, freshIp(), `${name}+t@outlook.com`), null);
  assert.equal(store.signup(now, freshIp(), "dan+t@outlook.com"), "tagged");
  assert.equal(store.signup(now, freshIp(), "dan@outlook.com"), null);
  assert.equal(attemptCounters({ email: "dan@outlook.com", ip: "192.0.2.1" }, now).some((c) => c.layer === "tagged"), false);
});

// ── The owner's email ──

test("a counter's binding tells whether two tries are held by the same full counter", () => {
  const now = at("2026-12-23T10:00:00Z");
  const of = (email: string, ip = "192.0.2.1") =>
    new Map(
      [...attemptCounters({ email, ip }, now), ...createCounters({ email }, now)].map((c) => [c.layer, counterBinding(c)] as const)
    );
  const tagged = of("jane+work@gmail.com");
  const plain = of("jane@gmail.com");
  const other = of("sam@agency.com");
  // The untagged address has no tag counter at all, and shares the inbox and the domain.
  assert.equal(plain.has("tagged"), false);
  assert.equal(tagged.get("mailbox"), plain.get("mailbox"));
  assert.equal(tagged.get("domain"), plain.get("domain"));
  // Another person on another domain shares neither, nor the repeat share, which hangs on the domain.
  for (const layer of ["mailbox", "domain", "repeat_hour", "repeat_day"] as const) {
    assert.notEqual(other.get(layer), plain.get(layer), layer);
  }
  assert.equal(of("box1@gmail.com").get("repeat_hour"), plain.get("repeat_hour"));
  // What holds every address: the network's tries and the route's ceilings.
  for (const layer of ["network_hour", "network_day", "lookups", "global_hour", "global_day"] as const) {
    assert.equal(other.get(layer), plain.get(layer), layer);
  }
  assert.notEqual(of("jane@gmail.com", "192.0.3.1").get("network_hour"), plain.get("network_hour"));

  // A refusal carries the binding of the counter that was full.
  const counters = createCounters({ email: "jane@gmail.com" }, now);
  const mailbox = counters.find((c) => c.layer === "mailbox")!;
  const decision = decideSignupLimit(counters, (id) => (id === mailbox.id ? mailbox.max : 0), now);
  assert.ok(!decision.allowed && decision.binding === counterBinding(mailbox));
});

test("the owner is told once a day, and only when a global ceiling refused", () => {
  const now = at("2026-12-23T10:00:00Z");
  assert.equal(shouldSendCeilingNotice("global_hour", {}, now), true);
  assert.equal(shouldSendCeilingNotice("global_day", {}, now), true);
  assert.equal(shouldSendCeilingNotice("repeat_hour", {}, now), true);
  assert.equal(shouldSendCeilingNotice("repeat_day", {}, now), true);
  for (const layer of ["tagged", "network_hour", "network_day", "lookups", "mailbox", "domain"] as const) {
    assert.equal(shouldSendCeilingNotice(layer, {}, now), false);
  }
  assert.equal(shouldSendCeilingNotice("global_hour", { ceilingNoticeSentAt: now - HOUR }, now), false);
  // Someone is sending it right now. If they never report back, the next refusal takes over.
  assert.equal(shouldSendCeilingNotice("global_hour", { ceilingNoticeClaimedAt: now - 1000 }, now), false);
  assert.equal(shouldSendCeilingNotice("global_hour", { ceilingNoticeClaimedAt: now - SIGNUP_NOTICE_CLAIM_MS }, now), true);
  // A failed send gives the claim back by storing 0.
  assert.equal(shouldSendCeilingNotice("global_hour", { ceilingNoticeClaimedAt: 0 }, now), true);

  assert.deepEqual(buildSignupCeilingEmail("2026-12-23"), buildSignupCeilingEmail("2026-12-23"));
  // Only counts that never go down may be remembered as full.
  const all: SignupLimitLayer[] = ["tagged", "network_hour", "network_day", "lookups", "mailbox", "domain", "repeat_hour", "repeat_day", "global_hour", "global_day"];
  assert.deepEqual(all.filter(refusalStaysTrue), ["lookups"]);
  assert.match(buildSignupCeilingEmail("2026-12-23").text, /5 accounts an hour, 12 a day, of which 3 and 8 for email domains that already signed up that day/);
});

// ── Replays ──

interface Try { at: number; ip: string; email: string }

/**
 * The shape of the burst of 2026-12-23 to 12-27, from the request log and the
 * accounts it left: 56 tries that made an account on five days (22, 20, 6, 5,
 * 3), the first 13 within 23 minutes, the second day's 20 all before 01:00
 * UTC, every call through another proxy. 48 of the addresses carried a random
 * plus tag on one of 36 inboxes at one free mail provider. Nothing here is a
 * real address, and the times inside a day are spread evenly.
 */
function burstTimeline(addressFor: (n: number) => string): Try[] {
  const spread = (count: number, from: string, to: string): number[] =>
    Array.from({ length: count }, (_, i) => at(from) + Math.floor(((at(to) - at(from)) * i) / Math.max(1, count - 1)));
  const times = [
    ...spread(13, "2026-12-23T22:12:00Z", "2026-12-23T22:35:00Z"),
    ...spread(9, "2026-12-23T22:50:00Z", "2026-12-23T23:55:00Z"),
    ...spread(20, "2026-12-24T00:02:00Z", "2026-12-24T00:58:00Z"),
    ...spread(6, "2026-12-25T08:00:00Z", "2026-12-25T20:00:00Z"),
    ...spread(5, "2026-12-26T08:00:00Z", "2026-12-26T20:00:00Z"),
    ...spread(3, "2026-12-27T01:01:00Z", "2026-12-27T20:06:00Z"),
  ];
  return times.map((time, n) => ({ at: time, ip: `100.${64 + (n >> 6)}.${n}.${10 + n}`, email: addressFor(n) }));
}

function replay(timeline: Try[]): { made: number; byDay: Record<string, number>; refusedBy: Partial<Record<SignupLimitLayer, number>> } {
  const store = new Counts();
  const byDay: Record<string, number> = {};
  const refusedBy: Partial<Record<SignupLimitLayer, number>> = {};
  let made = 0;
  for (const one of timeline) {
    const refused = store.signup(one.at, one.ip, one.email);
    if (refused === "exists") continue;
    if (refused) {
      refusedBy[refused] = (refusedBy[refused] ?? 0) + 1;
      continue;
    }
    made++;
    byDay[utcDay(one.at)] = (byDay[utcDay(one.at)] ?? 0) + 1;
  }
  return { made, byDay, refusedBy };
}

test("replay: the burst as it came, tags and all, is cut from 56 to 20", () => {
  // 48 tagged and 8 plain addresses over 36 inboxes, as in the burst.
  const timeline = burstTimeline((n) =>
    n % 7 === 3 ? `box${n % 36}@bigmail.com` : `box${n % 36}+r${n}x${(n * 7919) % 1000}@bigmail.com`
  );
  assert.equal(timeline.length, 56);
  assert.equal(new Set(timeline.map((t) => t.ip)).size, 56);
  assert.equal(timeline.filter((t) => t.email.includes("+")).length, 48);
  assert.equal(new Set(timeline.map((t) => t.email.replace(/\+[^@]*/, ""))).size, 36);

  const result = replay(timeline);
  assert.deepEqual(result.byDay, {
    "2026-12-23": 5,
    "2026-12-24": 4,
    "2026-12-25": 4,
    "2026-12-26": 4,
    "2026-12-27": 3,
  });
  assert.equal(result.made, 20);
  // 3 tagged a day, and the plain ones only as fast as one domain may repeat:
  // its first account and 3 more in an hour. The second night came in one hour.
  assert.deepEqual(result.refusedBy, { tagged: 33, repeat_hour: 3 });
});

test("replay: the burst without tags, as the script wrote them from 12-25, gets 4 an hour and 5 a day at its mail provider", () => {
  const timeline = burstTimeline((n) => `box${n % 36}@bigmail.com`);
  const result = replay(timeline);
  assert.deepEqual(result.byDay, {
    "2026-12-23": 5,
    "2026-12-24": 4,
    "2026-12-25": 5,
    "2026-12-26": 5,
    "2026-12-27": 3,
  });
  assert.equal(result.made, 22);
  assert.deepEqual(result.refusedBy, { repeat_hour: 27, domain: 7 });

  // The first night: 9 accounts where there were 42, and the fifth try is the first refusal.
  const store = new Counts();
  assert.equal(timeline.findIndex((one) => store.signup(one.at, one.ip, one.email) !== null), 4);
});

test("replay: the burst with a new domain every time is held by the ceilings alone", () => {
  // The script's next move: no tags, a new inbox on a new domain every time,
  // still a new proxy every time. Only the limits that ignore the caller's
  // choices are left.
  const timeline = burstTimeline((n) => `dev@company-${n}.com`);
  const result = replay(timeline);

  // The first night: 5 of the first 15 tries, 5 of the next 7, 5 of the 20 after midnight.
  assert.deepEqual(result.byDay, {
    "2026-12-23": 10,
    "2026-12-24": 5,
    "2026-12-25": 6,
    "2026-12-26": 5,
    "2026-12-27": 3,
  });
  assert.equal(result.made, 29);
  assert.deepEqual(result.refusedBy, { global_hour: 27 });

  // The sixth try, 10 minutes in, is the first one refused.
  const store = new Counts();
  const firstRefused = timeline.findIndex((one) => store.signup(one.at, one.ip, one.email) !== null);
  assert.equal(firstRefused, 5);
  assert.equal(utcHour(timeline[firstRefused].at), "2026-12-23T22");
});

test("replay: a script that keeps going all day gets 12 accounts, where it could get 100", () => {
  // One try every 10 minutes for a day, each from a new network with a new plain address on a new domain.
  const start = at("2026-12-23T00:00:00Z");
  const timeline: Try[] = Array.from({ length: 144 }, (_, n) => ({
    at: start + n * 10 * MIN,
    ip: `100.${64 + (n >> 6)}.${n % 256}.9`,
    email: `dev@company-${n}.com`,
  }));
  const result = replay(timeline);
  assert.equal(result.made, AGENT_SIGNUP_LIMITS.globalPerDay);
  assert.deepEqual(result.refusedBy, { global_hour: 2, global_day: 130 });
});

test("replay: normal use is never refused", () => {
  // A day far busier than any the route has had (7 real accounts in its first
  // 11 weeks, never 2 on one day): colleagues behind one office address, a
  // person who retries after a 409, a small rush after a post, someone who
  // uses their one tagged address, and a few more in the evening.
  const day = at("2027-01-12T00:00:00Z");
  const store = new Counts();
  const refusals: unknown[] = [];
  const run = (when: number, ip: string, email: string, taken = false) => {
    const refused = store.signup(when, ip, email, taken);
    if (refused !== null && refused !== "exists") refusals.push({ when: new Date(when).toISOString(), email, refused });
  };

  // An office: three colleagues, one address, within the hour.
  for (let i = 0; i < 3; i++) run(day + 9 * HOUR + i * 10 * MIN, "192.0.2.44", `person${i}@agency.com`);
  // Someone whose first address already had an account, then their other one.
  run(day + 10 * HOUR + 50 * MIN, "198.51.100.20", "old@gmail.com", true);
  run(day + 10 * HOUR + 51 * MIN, "198.51.100.20", "new@gmail.com");
  // A post lands at 14:00: four signups in that hour, three of them Gmail.
  for (let i = 0; i < 3; i++) run(day + 14 * HOUR + i * 9 * MIN, `203.0.${i}.7`, `maker${i}@gmail.com`);
  run(day + 14 * HOUR + 40 * MIN, "203.0.9.7", "cto@startup.io");
  // A tagged address, the way some people file their mail.
  run(day + 16 * HOUR, "203.0.50.7", "sam+exit1@fastmail.com");
  // The evening, to 12 in the day.
  for (let i = 0; i < 3; i++) run(day + (17 + i) * HOUR, `203.0.${60 + i}.7`, `late${i}@outlook.com`);

  assert.deepEqual(refusals, []);
  assert.equal(store.get(signupsDayCounterId(day)), 12);

  // And the usual week: one account on some days, none on most.
  const quiet = new Counts();
  for (const dayOffset of [0, 3, 4, 9, 20, 41]) {
    assert.equal(quiet.signup(day + dayOffset * DAY + 11 * HOUR, freshIp(), freshEmail()), null);
  }
});
