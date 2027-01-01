// What a domain lookup leads to: one notice at most, and the marks to store.
import test from "node:test";
import assert from "node:assert/strict";
import {
  daysUntil, domainStatus, nextLookAt, planDomainNotice, registryStage, type DomainExpiryFacts, type DomainNotice,
} from "../domain-expiry-policy";
import { domainAlertCopy } from "../domain-alert-copy";
import { impureRequires } from "./pure-imports";

const DAY = 24 * 60 * 60 * 1000;
const EXPIRY = Date.UTC(2027, 5, 10, 12);
const YEAR = 365 * DAY;
const AUTO = ["auto renew period", "client transfer prohibited"];
const GOOD = ["client transfer prohibited"];

test("the rules and the copy import no infrastructure", () => {
  assert.deepEqual(impureRequires("domain-expiry-policy"), []);
  assert.deepEqual(impureRequires("domain-alert-copy"), []);
});

/** A domain looked up again and again, as the schedule does. */
class Domain {
  state: DomainExpiryFacts["previous"] = {};
  muted = false;
  constructor(readonly thresholds = [30, 14, 7, 1], expiryDate?: number, alertsSent: number[] = []) {
    this.state = { expiryDate, alertsSent };
  }
  look(now: number, expiryDate: number | undefined, registryStatus: string[] = GOOD, createdDate?: number): DomainNotice | null {
    const { notice, alertsSent } = planDomainNotice({
      previous: this.state, lookup: { expiryDate, registryStatus, createdDate }, thresholds: this.thresholds, now, muted: this.muted,
    });
    this.state = { expiryDate, createdDate, daysUntilExpiry: daysUntil(expiryDate, now), alertsSent };
    return notice;
  }
  kinds(from: number, to: number, at: (now: number) => [number, string[]]): string[] {
    const out: string[] = [];
    for (let now = from; now <= to; now += DAY / 2) {
      const notice = this.look(now, ...at(now));
      if (notice) out.push(notice.kind === "expiring" ? `expiring ${notice.threshold}` : notice.kind);
    }
    return out;
  }
}

test("never renewed: every threshold, then expired once, then quiet", () => {
  const told = new Domain().kinds(EXPIRY - 40 * DAY, EXPIRY + 60 * DAY, () => [EXPIRY, GOOD]);
  assert.deepEqual(told, ["expiring 30", "expiring 14", "expiring 7", "expiring 1", "expired"]);
});

test("the last 24 hours are not expired, and a date without a time runs through its day", () => {
  assert.equal(daysUntil(EXPIRY, EXPIRY - 1), 0);
  assert.equal(daysUntil(EXPIRY, EXPIRY), -1);
  const midnight = Date.UTC(2027, 5, 10);
  assert.equal(daysUntil(midnight, midnight + DAY - 1), 0);
  assert.equal(daysUntil(midnight, midnight + DAY), -1);
  assert.equal(daysUntil(undefined, EXPIRY), undefined);
  assert.equal(domainStatus(0, "good"), "expiring_soon");
  assert.equal(new Domain([1], EXPIRY, [1]).look(EXPIRY - 1000, EXPIRY), null);
  assert.equal(new Domain([1], EXPIRY).look(EXPIRY - 1000, EXPIRY)?.kind, "expiring");
});

test("a domain from before this rule, expired long ago, gets no mail; a fresh one gets one", () => {
  const old = new Domain([30, 1], EXPIRY, [30, 1]);
  old.state.daysUntilExpiry = -9;
  assert.equal(old.look(EXPIRY + 9 * DAY, EXPIRY), null);
  assert.deepEqual(old.state.alertsSent, [30, 1, 0]);

  const fresh = new Domain([30, 1], EXPIRY, [30, 1]);
  fresh.state.daysUntilExpiry = -3;
  assert.equal(fresh.look(EXPIRY + 3 * DAY, EXPIRY)?.kind, "expired");

  // Not seen since before it expired (paused, or lookups failed): worth telling.
  const unseen = new Domain([30, 1], EXPIRY, [30, 1]);
  unseen.state.daysUntilExpiry = 1;
  assert.equal(unseen.look(EXPIRY + 20 * DAY, EXPIRY)?.kind, "expired");
  // Monitoring just switched on for an expired domain: told at once, as before.
  assert.equal(new Domain().look(EXPIRY + 90 * DAY, EXPIRY)?.kind, "expired");
});

test("renewed before the date: told once, and next year's warnings all come", () => {
  const d = new Domain();
  const told = d.kinds(EXPIRY - 40 * DAY, EXPIRY + YEAR + 2 * DAY, (now) => [now < EXPIRY - 10 * DAY ? EXPIRY : EXPIRY + YEAR, GOOD]);
  assert.deepEqual(told, ["expiring 30", "expiring 14", "renewed", "expiring 30", "expiring 14", "expiring 7", "expiring 1", "expired"]);
});

test("extended by the registry: never called renewed until the status is gone", () => {
  const at = (now: number): [number, string[]] =>
    now < EXPIRY ? [EXPIRY, GOOD] : [EXPIRY + YEAR, now < EXPIRY + 45 * DAY ? AUTO : GOOD];
  const d = new Domain();
  assert.deepEqual(d.kinds(EXPIRY - 2 * DAY, EXPIRY + 44 * DAY, at), ["expiring 7", "expiring 1", "registry_extended"]);
  assert.deepEqual(d.kinds(EXPIRY + 44 * DAY, EXPIRY + 100 * DAY, at), ["renewed"]);
  assert.deepEqual(d.state.alertsSent, []);
});

test("extended by the registry, then deleted: redemption and deletion are told once each", () => {
  const d = new Domain([30], EXPIRY, [30]);
  const told = d.kinds(EXPIRY, EXPIRY + 90 * DAY, (now) => [EXPIRY + YEAR,
    now < EXPIRY + 40 * DAY ? AUTO : now < EXPIRY + 70 * DAY ? ["pending delete", "redemption period"] : ["pendingDelete"]]);
  assert.deepEqual(told, ["registry_extended", "redemption", "pending_delete"]);
});

test("bought back out of redemption: renewed once the domain is in good standing", () => {
  const d = new Domain([30], EXPIRY, [30, 0]);
  assert.equal(d.look(EXPIRY + 50 * DAY, EXPIRY, ["redemptionPeriod"])?.kind, "redemption");
  assert.equal(d.look(EXPIRY + 51 * DAY, EXPIRY + YEAR, ["pendingRestore"]), null);
  assert.equal(d.look(EXPIRY + 58 * DAY, EXPIRY + YEAR, [])?.kind, undefined, "no status is no proof");
  assert.equal(d.look(EXPIRY + 59 * DAY, EXPIRY + YEAR, GOOD)?.kind, "renewed");
  assert.equal(d.look(EXPIRY + 60 * DAY, EXPIRY + YEAR, GOOD), null);
});

test("somebody else registered the name: not a renewal", () => {
  const d = new Domain([30], EXPIRY, [30, 0, -2, -3]);
  d.state.createdDate = EXPIRY - 3 * YEAR;
  assert.equal(d.look(EXPIRY + 80 * DAY, EXPIRY + 80 * DAY + YEAR, GOOD, EXPIRY + 79 * DAY), null);
  assert.deepEqual(d.state.alertsSent, []);
});

test("already extended when this rule arrived: nothing is sent", () => {
  const d = new Domain([30], EXPIRY + YEAR);
  assert.deepEqual(d.kinds(EXPIRY + 5 * DAY, EXPIRY + 60 * DAY, (now) => [EXPIRY + YEAR, now < EXPIRY + 45 * DAY ? AUTO : GOOD]), []);
});

test("marks left over from a renewal that was stored without clearing them are dropped", () => {
  const d = new Domain([60, 30], EXPIRY, [60, 30]);
  assert.equal(d.look(EXPIRY - 200 * DAY, EXPIRY), null);
  assert.deepEqual(d.state.alertsSent, []);
  const near = new Domain([60, 30], EXPIRY, [60]);
  near.look(EXPIRY - 50 * DAY, EXPIRY);
  assert.deepEqual(near.state.alertsSent, [60]);
});

test("muted: nothing is told or marked, and it goes out later", () => {
  const d = new Domain([30]);
  d.muted = true;
  assert.equal(d.look(EXPIRY - 20 * DAY, EXPIRY), null);
  assert.deepEqual(d.state.alertsSent, []);
  d.muted = false;
  assert.equal(d.look(EXPIRY - 19 * DAY, EXPIRY)?.kind, "expiring");
});

test("a threshold the new date is already inside is not warned about right after the renewal", () => {
  const d = new Domain([365, 30], EXPIRY, [365, 30]);
  assert.equal(d.look(EXPIRY - DAY, EXPIRY + YEAR - 2 * DAY)?.kind, "renewed");
  assert.equal(d.look(EXPIRY, EXPIRY + YEAR - 2 * DAY), null);
});

test("registry stages in both spellings", () => {
  const cases: Array<[string[] | undefined, string]> = [
    [undefined, "unknown"], [[], "unknown"], [["active"], "good"], [["clientDeleteProhibited", "renewPeriod"], "good"],
    [["autoRenewPeriod https://icann.org/epp#autoRenewPeriod"], "auto_renew"], [["auto renew period"], "auto_renew"],
    [["pending delete", "redemption period"], "redemption"], [["pendingDelete"], "pending_delete"],
    [["pending delete", "pending restore"], "restoring"],
    [["ok / autoRenewPeriod"], "auto_renew"], [["pendingDelete / redemptionPeriod"], "redemption"],
    [["clientTransferProhibited, clientDeleteProhibited"], "good"],
  ];
  for (const [list, stage] of cases) assert.equal(registryStage(list), stage, String(list));
  assert.equal(domainStatus(300, "redemption"), "expired");
  assert.equal(domainStatus(300, "pending_delete"), "expired");
  assert.equal(domainStatus(300, "auto_renew"), "active");
  assert.equal(nextLookAt(7 * DAY, "auto_renew", 0), DAY);
  assert.equal(nextLookAt(7 * DAY, "good", 0), 7 * DAY);
});

test("no message says that nothing more is needed, and the registry's own extension asks to check the payment", () => {
  const kinds: DomainNotice[] = [
    { kind: "expiring", threshold: 1, daysUntilExpiry: 0 }, { kind: "expired" }, { kind: "registry_extended" },
    { kind: "redemption" }, { kind: "pending_delete" }, { kind: "renewed", newExpiryDate: EXPIRY },
  ];
  for (const notice of kinds) {
    const copy = domainAlertCopy(notice, "a.com");
    assert.doesNotMatch(JSON.stringify(copy), /no further action|[\u2013\u2014]/i);
  }
  const extended = domainAlertCopy({ kind: "registry_extended" }, "a.com");
  assert.equal(extended.event, "domain_expiring");
  assert.match(extended.message, /by itself.*registrar.*paid/);
  assert.match(domainAlertCopy(kinds[0], "a.com").subject, /less than a day/);
});

test("a date that was read with day and month swapped and is now right is not a renewal", () => {
  const now = Date.UTC(2027, 0, 2, 12);
  // 01/05/2027 was read as 5 January, and warned about. It is 1 May.
  const later = new Domain([30, 14, 7, 1], Date.UTC(2027, 0, 5), [30, 14, 7]);
  assert.equal(later.look(now, Date.UTC(2027, 4, 1)), null);
  assert.deepEqual(later.state.alertsSent, []);
  assert.equal(later.look(Date.UTC(2027, 3, 5), Date.UTC(2027, 4, 1))?.kind, "expiring");
  // The same, read on a machine in Central European Time.
  assert.equal(new Domain([7], Date.UTC(2027, 0, 4, 23), [7]).look(now, Date.UTC(2027, 4, 1)), null);
  // 03/02/2027 was read as 2 March. The warning that is due for 3 February comes.
  const sooner = new Domain([60, 30], Date.UTC(2027, 2, 2), [60]);
  assert.equal(sooner.look(now + 5 * DAY, Date.UTC(2027, 1, 3))?.kind, "expiring");
  // Passed long ago under the right date: nothing.
  const past = new Domain([30], Date.UTC(2026, 11, 1), []);
  assert.equal(past.look(now, Date.UTC(2026, 0, 12)), null);
  // A whole year on is a renewal, also when the days happen to mirror.
  assert.equal(new Domain([30], Date.UTC(2027, 0, 5)).look(now, Date.UTC(2028, 4, 1))?.kind, "renewed");
});

test("a date we could not read before: no renewal, no old expiry, but the warnings that are due", () => {
  const before = (): Domain => { const d = new Domain([30, 7]); d.state.lastCheckedAt = EXPIRY - 60 * DAY; return d; };
  assert.equal(before().look(EXPIRY - 100 * DAY, EXPIRY), null);
  assert.equal(before().look(EXPIRY - 5 * DAY, EXPIRY)?.kind, "expiring");
  assert.equal(before().look(EXPIRY + 40 * DAY, EXPIRY), null);
});
