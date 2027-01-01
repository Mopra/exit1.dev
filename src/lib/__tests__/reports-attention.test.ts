import test from "node:test";
import assert from "node:assert/strict";
import type { Website } from "../../types";
import { attentionReasons, isDownNow } from "../reports/attention.ts";
import { certificateWindows, expiringOf, expiryText, knownExpiry, mergeShared } from "../reports/coming-up.ts";
import { worthKnowing } from "../reports/worth-knowing.ts";
import { type AbsoluteSpan, DAY, HOUR, makeCheck, MIN, model, utc } from "./reports-kit.ts";

const THROUGH = utc("2026-12-31 14:10");
const NOW = utc("2026-12-31 15:30");
const FIREWALL = "Blocked by Cloudflare firewall (HTTP 403): the monitor never reached your origin server.";

const reasons = (spans: AbsoluteSpan[], more: Partial<Website> = {}, days: 7 | 30 | 90 = 30) =>
  model({ through: THROUGH, loaded: 181, nowMs: NOW, spans: { a: spans }, more: { a: more }, period: { days } }).rows[0].attention;
const texts = (...args: Parameters<typeof reasons>) => reasons(...args).map((r) => `${r.rank} ${r.text}`);
/** n outages of some minutes, a day apart. */
const outages = (n: number, minutes: number, first = "2026-12-28 03:00"): AbsoluteSpan[] =>
  Array.from({ length: n }, (_, i) => ["d", utc(first) - i * DAY, utc(first) - i * DAY + minutes * MIN]);

test("down now: with the time, and the date when it was not today", () => {
  assert.deepEqual(texts([], { status: "offline", lastStatusChange: utc("2026-12-31 15:02") }), ["0 Down now, since 15:02"]);
  assert.deepEqual(texts([], { status: "offline", lastStatusChange: utc("2026-12-30 15:02") }), ["0 Down now, since 30 Dec, 15:02"]);
  assert.deepEqual(texts([["d", utc("2026-12-31 14:00"), THROUGH]], { status: "offline" }), ["0 Down now, since 14:00"]);
  assert.deepEqual(texts([], { status: "offline" }), ["0 Down now"]);
});

test("not down now: paused, in maintenance, or stopped by a firewall", () => {
  const offline = { status: "offline" } as const;
  assert.equal(isDownNow(makeCheck("a", offline)), true);
  assert.equal(isDownNow(makeCheck("a", { ...offline, lastError: "HTTP 502" })), true);
  assert.equal(isDownNow(makeCheck("a", { ...offline, disabled: true })), false);
  assert.equal(isDownNow(makeCheck("a", { ...offline, maintenanceMode: true })), false);
  assert.equal(isDownNow(makeCheck("a", { ...offline, lastError: FIREWALL })), false);
  assert.equal(isDownNow(makeCheck("a", { ...offline, lastError: "Cloudflare challenge page (HTTP 403): the monitor" })), false);
  assert.equal(isDownNow(makeCheck("a", { status: "online" })), false);
});

test("a period that is over does not say what is down now", () => {
  const past = model({ through: THROUGH, spans: { a: [] }, more: { a: { status: "offline" } }, period: { from: "2026-12-01", to: "2026-12-07" } });
  assert.deepEqual(past.rows[0].attention, []);
  assert.equal(past.rows[0].status, "clean");
});

test("down now is never clean, and ends the streak", () => {
  const [r] = model({ through: THROUGH, spans: { a: [] }, more: { a: { status: "offline" } } }).rows;
  assert.deepEqual([r.status, r.current.days], ["down", 0]);
});

test("blocked at the end of the period", () => {
  const since = utc("2026-12-22 09:00");
  const off = { status: "offline", lastError: FIREWALL } as const;
  assert.deepEqual(texts([["b", since, THROUGH]], off), ["2 Has blocked our checks since 22 Dec, so we cannot say if it was up"]);
  assert.deepEqual(texts([["b", 0, THROUGH]], off), ["2 Has blocked our checks since before 4 Jul, so we cannot say if it was up"]);
  assert.deepEqual(texts([["b", since, THROUGH - 1]], off), []);
  assert.deepEqual(texts([["b", since, THROUGH]]), ["2 Blocked our checks from 22 Dec to 31 Dec, so we cannot say if it was up"], "answers again since the last count");
  const past = model({ through: THROUGH, spans: { a: [["b", utc("2026-12-07 04:00"), utc("2026-12-08")]] }, period: { from: "2026-12-01", to: "2026-12-07" } });
  assert.equal(past.rows[0].attention[0].text, "Blocked our checks on 7 Dec, so we cannot say if it was up");
  const cut = model({ through: THROUGH, endDay: "2026-12-07", spans: { a: [["b", utc("2026-12-07 04:00"), utc("2026-12-09")]] }, period: { from: "2026-12-01", to: "2026-12-07" } });
  assert.equal(cut.rows[0].attention[0].text, "Blocked our checks from 7 Dec on, so we cannot say if it was up");
});

test("outages: the limits for 7, 30 and 90 days", () => {
  assert.deepEqual(texts(outages(2, 5)), []);
  assert.deepEqual(texts(outages(3, 5)), ["3 Went down 3 times"]);
  assert.deepEqual(texts(outages(3, 5), {}, 7), ["3 Went down 3 times"]);
  assert.deepEqual(texts(outages(5, 5), {}, 90), []);
  assert.deepEqual(texts(outages(6, 5), {}, 90), ["3 Went down 6 times"]);
  assert.deepEqual(texts(outages(1, 59)), []);
  assert.deepEqual(texts(outages(1, 60)), ["3 Down about 1 h on 28 Dec"]);
  assert.deepEqual(texts(outages(2, 30)), ["3 Down about 1 h in 2 outages"]);
  assert.deepEqual(texts(outages(1, 179), {}, 90), []);
  assert.deepEqual(texts(outages(1, 180), {}, 90), ["3 Down about 3 h on 28 Dec"]);
});

test("outages in a joint event are not the monitor's own", () => {
  const at = utc("2026-12-10 03:00");
  const m = model({ through: THROUGH, spans: { a: [["d", at, at + 3 * HOUR]], b: [["d", at, at + 2 * HOUR]] } });
  assert.deepEqual(m.attention, []);
  assert.deepEqual(m.middle.map((r) => r.check.id), ["a", "b"]);
  const filtered = model({ through: THROUGH, spans: { a: [["d", at, at + 3 * HOUR]], b: [["d", at, at + 2 * HOUR]] }, scope: { kind: "check", id: "a" } });
  assert.deepEqual(filtered.attention, [], "also when the other one is hidden");
});

test("R2 has its places: a cause behind the text, and slower last", () => {
  const own = [{ id: "a:1", checkId: "a", startMs: utc("2026-12-10"), endMs: utc("2026-12-10 03:10"), ongoing: false }];
  const r = attentionReasons({
    n: 30, timeZone: "UTC", nowMs: NOW, downNow: null, expiring: [], blocked: null, own, ownDown: { ms: 190 * 60_000, atLeast: false, carried: null }, failedAfter: null,
    extras: { cause: "Certificate expired", slower: { sinceMs: utc("2026-12-10"), nowMs: 1480, wasMs: 610 } },
  });
  assert.deepEqual(r.map((x) => x.text), ["Down about 3 h 10 min on 10 Dec: certificate expired", "Slower since about 10 Dec"]);
});

test("order: rank, then most down time, then name; five at most, the rest folds", () => {
  const cert = (day: string) => ({ sslCertificate: { valid: true, validFrom: utc(day) - 90 * DAY, validTo: utc(day), lastChecked: NOW } });
  const m = model({
    through: THROUGH, nowMs: NOW,
    spans: {
      zeta: outages(3, 9, "2026-12-27 03:00"), beta: outages(3, 9, "2026-12-26 09:00"), worst: outages(3, 50, "2026-12-25 15:00"), fewer: outages(3, 2, "2026-12-24 20:00"),
      cert: [], blocked: [["b", utc("2026-12-22"), THROUGH]], down: [], small: outages(1, 5, "2026-12-20 23:00"), quiet: [],
    },
    more: { cert: cert("2027-01-05"), blocked: { status: "offline", lastError: FIREWALL }, down: { status: "offline" } },
  });
  assert.deepEqual(m.rows.map((r) => r.check.id), ["down", "cert", "blocked", "worst", "beta", "zeta", "fewer", "small", "quiet"]);
  assert.deepEqual(m.attention.map((r) => r.check.id), ["down", "cert", "blocked", "worst", "beta"]);
  assert.deepEqual(m.middle.map((r) => r.check.id), ["zeta", "fewer", "small"]);
  assert.deepEqual(m.quiet.map((r) => r.check.id), ["quiet"]);
  assert.deepEqual(m.worthKnowing.map((w) => w.text), ["cert: certificate expires in 5 days", "blocked blocks our checks"]);
});

// ------------------------------------------------------------------ coming up

test("certificates: windows follow the lifetime", () => {
  assert.deepEqual(certificateWindows(365 * DAY), { show: 30 * DAY, urgent: 14 * DAY });
  assert.deepEqual(certificateWindows(90 * DAY), { show: 30 * DAY, urgent: 14 * DAY });
  assert.deepEqual(certificateWindows(48 * DAY), { show: 16 * DAY, urgent: 8 * DAY });
  assert.deepEqual(certificateWindows(6 * DAY), { show: 2 * DAY, urgent: DAY });
  assert.deepEqual(certificateWindows(null), { show: 30 * DAY, urgent: 14 * DAY });
});

test("an expiry date needs a recent lookup, and a passed one a lookup after it", () => {
  const soon = NOW + 5 * DAY;
  assert.equal(knownExpiry(soon, NOW - 8 * DAY, NOW), soon);
  assert.equal(knownExpiry(soon, NOW - 8 * DAY - 1, NOW), null);
  assert.equal(knownExpiry(soon, undefined, NOW), null);
  assert.equal(knownExpiry(NOW - DAY, NOW - HOUR, NOW), NOW - DAY);
  assert.equal(knownExpiry(NOW - DAY, NOW - 2 * DAY, NOW), null);
  assert.equal(knownExpiry(undefined, NOW, NOW), null);
});

const certificate = (left: number, life = 90 * DAY): Partial<Website> =>
  ({ sslCertificate: { valid: true, validFrom: NOW + left - life, validTo: NOW + left, lastChecked: NOW } });
const domain = (left: number, enabled = true): Partial<Website> =>
  ({ domainExpiry: { enabled, domain: "a.example", status: "active", expiryDate: NOW + left, lastCheckedAt: NOW, consecutiveErrors: 0, alertThresholds: [], alertsSent: [] } });
const comingUp = (checks: Website[], timeZone = "UTC") => mergeShared(expiringOf(checks, NOW, timeZone));
const soon = (more: Partial<Website>) => comingUp([makeCheck("a", more)]);

test("what shows, and what is urgent", () => {
  assert.equal(soon(certificate(30 * DAY)).length, 1);
  assert.equal(soon(certificate(30 * DAY + 1)).length, 0);
  assert.equal(soon(certificate(14 * DAY))[0].urgent, true);
  assert.equal(soon(certificate(14 * DAY + 1))[0].urgent, false);
  assert.equal(soon(certificate(17 * DAY, 48 * DAY)).length, 0);
  assert.equal(soon(domain(60 * DAY)).length, 1);
  assert.equal(soon(domain(60 * DAY + 1)).length, 0);
  assert.equal(soon(domain(14 * DAY))[0].urgent, true);
  assert.equal(soon(domain(5 * DAY, false)).length, 0);
  assert.deepEqual(soon({ ...certificate(20 * DAY), ...domain(3 * DAY) }).map((x) => x.kind), ["domain", "certificate"]);
});

test("days are counted on the reader's calendar", () => {
  const say = (validTo: string, timeZone = "UTC") => {
    const [item] = comingUp([makeCheck("a", { sslCertificate: { valid: true, validTo: utc(validTo), lastChecked: NOW } })], timeZone);
    return [item.days, expiryText(item, NOW, timeZone, true), expiryText(item, NOW, timeZone, false)];
  };
  assert.deepEqual(say("2027-01-05 01:00"), [5, "expires in 5 days, on 5 Jan", "expires in 5 days"]);
  assert.deepEqual(say("2027-01-01 01:00"), [1, "expires tomorrow, on 1 Jan", "expires tomorrow"]);
  assert.deepEqual(say("2026-12-31 20:00"), [0, "expires today", "expires today"]);
  assert.deepEqual(say("2026-12-31 20:00", "Asia/Tokyo"), [0, "expires today", "expires today"]);
  assert.deepEqual(say("2026-12-31 23:30", "Europe/Copenhagen"), [1, "expires tomorrow, on 1 Jan", "expires tomorrow"]);
  assert.deepEqual(say("2026-12-31 10:00"), [-1, "expired on 31 Dec", "has expired"], "below 0 is expired");
  assert.equal(say("2026-12-30 23:00")[0], -1);
  assert.equal(say("2026-12-28 10:00")[0], -3);
});

test("monitors on one domain make one entry, with the newest lookup", () => {
  const on = (id: string, left: number, seenAgo: number, name = "fernway.example") => {
    const d = domain(left).domainExpiry!;
    return makeCheck(id, { domainExpiry: { ...d, domain: name, lastCheckedAt: NOW - seenAgo } });
  };
  const three = comingUp([on("shop", 9 * DAY, 0), on("api", 9 * DAY, DAY), on("web", 9 * DAY, DAY, "Fernway.example"), on("other", 9 * DAY, 0, "other.example")]);
  assert.deepEqual(three.map((x) => x.name), ["fernway.example (3 monitors)", "other"]);
  assert.deepEqual([three[0].days, three[0].urgent, three[0].kind], [9, true, "domain"]);
  assert.deepEqual(comingUp([on("shop", 9 * DAY, 2 * DAY), on("api", 374 * DAY, DAY)]), [], "renewed, and one has not looked again yet");
});

test("a certificate is shared only on the same host with the same end", () => {
  const at = (id: string, url: string, left = 5 * DAY) => makeCheck(id, { url, ...certificate(left) });
  const names = (...checks: Website[]) => comingUp(checks).map((x) => x.name);
  assert.deepEqual(names(at("a", "https://x.example/one"), at("b", "https://X.example/two")), ["x.example (2 monitors)"]);
  assert.deepEqual(names(at("a", "https://x.example"), at("b", "https://www.x.example")), ["a", "b"]);
  assert.deepEqual(names(at("a", "https://x.example"), at("b", "https://x.example:8443")), ["a", "b"]);
  assert.deepEqual(names(at("a", "https://x.example"), at("b", "https://x.example", 6 * DAY)), ["a", "b"]);
  assert.deepEqual(names(at("a", "not a url"), at("b", "not a url")), ["a", "b"]);
});

test("in the model: one line for a shared domain, and every monitor keeps its own reason", () => {
  const m = model({ through: THROUGH, nowMs: NOW, spans: { a: [], b: [], c: [] }, more: { a: domain(5 * DAY), b: domain(5 * DAY) } });
  assert.deepEqual(m.comingUp.map((x) => x.name), ["a.example (2 monitors)"]);
  assert.deepEqual(m.worthKnowing.map((w) => w.text), ["a.example (2 monitors): domain expires in 5 days"]);
  assert.deepEqual(m.attention.map((r) => r.attention[0].text), ["Domain a.example expires in 5 days, on 5 Jan (2 monitors)"]);
});

test("one expiring domain takes one place under Needs a look", () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const own = { ...domain(5 * DAY), ...certificate(3 * DAY) };
  const build = (more: Record<string, Partial<Website>>, scope = { kind: "all" } as Parameters<typeof model>[0]["scope"]) => model({
    through: THROUGH, nowMs: NOW, scope, more,
    spans: { ...Object.fromEntries(ids.map((id) => [id, []])), worst: outages(3, 50), quiet: [] },
  });
  const all = Object.fromEntries(ids.map((id) => [id, domain(5 * DAY)]));
  const m = build(all);
  assert.deepEqual(m.attention.map((r) => r.check.id), ["a", "worst"]);
  assert.equal(m.attention[0].attention[0].text, "Domain a.example expires in 5 days, on 5 Jan (6 monitors)");
  assert.deepEqual(m.middle.map((r) => r.check.id), ["b", "c", "d", "e", "f"]);
  assert.equal(m.middle[0].attention[0].text, "Domain expires in 5 days, on 5 Jan", "its own row still says it");
  assert.deepEqual(m.quiet.map((r) => r.check.id), ["quiet"]);
  assert.ok(m.rows.includes(m.attention[0]), "the lists hold the rows themselves");

  const withOwn = build({ ...all, b: own, c: { ...domain(5 * DAY), status: "offline" } });
  assert.deepEqual(withOwn.attention.map((r) => r.check.id), ["c", "a", "b", "worst"], "another reason keeps its place");
  assert.match(withOwn.attention[1].attention[0].text, /\(6 monitors\)$/, "the count is that of Coming up");
  assert.deepEqual(withOwn.attention[2].attention.map((x) => x.text), ["Certificate expires in 3 days, on 3 Jan", "Domain expires in 5 days, on 5 Jan"]);

  assert.equal(build({ a: domain(5 * DAY), b: { domainExpiry: { ...domain(5 * DAY).domainExpiry!, domain: "b.example" } } }).attention.length, 3, "two domains, two places");
  assert.equal(build(all, { kind: "check", id: "b" }).attention[0].attention[0].text, "Domain expires in 5 days, on 5 Jan");
  const cert = { url: "https://x.example", ...certificate(3 * DAY) };
  assert.equal(build({ a: cert, b: cert }).attention[0].attention[0].text, "Certificate of x.example expires in 3 days, on 3 Jan (2 monitors)");
});

test("worth knowing: four at most, and little for a single monitor", () => {
  const item = (days: number) => ({ checkId: "a", name: "Shop", kind: "domain" as const, expiresMs: NOW + days * DAY, days, urgent: true });
  const input = { solo: false, nowMs: NOW, timeZone: "UTC", comingUp: [1, 2, 3, 4, 5].map(item), rows: [] };
  assert.equal(worthKnowing(input).length, 4);
  assert.equal(worthKnowing(input)[0].text, "Shop: domain expires tomorrow");
  assert.deepEqual(worthKnowing({ ...input, solo: true }), []);
});

test("domain monitors are never up or down: no row, but their date counts", () => {
  const m = model({ through: THROUGH, nowMs: NOW, spans: { a: [], dom: null }, more: { dom: { type: "domain", ...domain(9 * DAY) } } });
  assert.deepEqual([m.rows.length, m.comingUp.length, m.noun], [1, 1, "site"]);
});
