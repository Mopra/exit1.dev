import test from "node:test";
import assert from "node:assert/strict";
import {
  countGivenUpAlert, GIVE_UP_EPISODE_MS, isFreshAlert, lateBy, mayBeTheMessage, planQueueEntry, webhookOrderKey,
  webhookRetryDelay, type WaitingAlert,
} from "../webhook-queue-policy";
import { addsDnsEvents, isTeamsUrl, normalizeEventList } from "../webhook-events";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (id: string, eventType: WaitingAlert["eventType"], createdAt = 0): WaitingAlert => ({ id, eventType, createdAt });

test("status: an UP waits behind its DOWN, the same news waits once", () => {
  assert.deepEqual(planQueueEntry([], "status", "website_down"), { queue: true, replaces: [] });
  assert.deepEqual(planQueueEntry([at("d1", "website_down")], "status", "website_up"), { queue: true, replaces: [] });
  assert.deepEqual(planQueueEntry([at("d1", "website_down")], "status", "website_down"), { queue: false, replaces: [] });
});

test("status: down again replaces the finished outage before it", () => {
  assert.deepEqual(
    planQueueEntry([at("d1", "website_down"), at("u1", "website_up")], "status", "website_down"),
    { queue: true, replaces: ["d1", "u1"] },
  );
});

test("dns keeps every change up to five, domain keeps the newest notice of a kind", () => {
  const five = ["1", "2", "3", "4", "5"].map((id) => at(id, "dns_record_changed"));
  assert.deepEqual(planQueueEntry(five.slice(0, 4), "dns", "dns_record_changed").replaces, []);
  assert.deepEqual(planQueueEntry(five, "dns", "dns_record_changed"), { queue: true, replaces: ["1"] });
  assert.deepEqual(
    planQueueEntry([at("e", "domain_expiring"), at("x", "domain_expired")], "domain", "domain_expiring").replaces, ["e"]);
});

test("retries: close together at first, never over an hour apart, the last one after exactly a day", () => {
  assert.equal(webhookRetryDelay(0, DAY), 5_000);
  assert.equal(webhookRetryDelay(HOUR, DAY), 15 * MIN);
  assert.equal(webhookRetryDelay(5 * HOUR, DAY), HOUR);
  let age = 0;
  let tries = 1;
  while (age < DAY) { age += webhookRetryDelay(age, DAY); tries++; }
  assert.equal(age, DAY);
  assert.ok(tries > 35 && tries < 60, `${tries} tries`);
});

test("a late alert says how late, one on time says nothing", () => {
  assert.equal(lateBy(0, 9 * MIN), null);
  assert.equal(lateBy(0, 25 * MIN), "25 minutes");
  assert.equal(lateBy(0, 2 * HOUR), "2 hours");
});

test("only an error that is not an outage, many times over, points at the message", () => {
  assert.equal(mayBeTheMessage(8, 500), true);
  assert.equal(mayBeTheMessage(7, 500), false);
  for (const status of [429, 502, 503, 504, undefined]) assert.equal(mayBeTheMessage(20, status), false);
});

test("an alert is fresh for its first hour, until it has had a retry", () => {
  assert.equal(isFreshAlert(0, 0, 59 * MIN), true);
  assert.equal(isFreshAlert(2, 0, MIN), false);
  assert.equal(isFreshAlert(0, 0, HOUR), false);
});

test("many alerts given up in one outage are one episode, three episodes switch off", () => {
  const t = 1_800_000_000_000;
  const first = countGivenUpAlert({}, t, 3);
  assert.deepEqual(first, { count: 1, countedAt: t, switchOff: false });
  const same = countGivenUpAlert(first, t + 11 * HOUR, 3);
  assert.deepEqual(same, { count: 1, countedAt: t, switchOff: false });
  const second = countGivenUpAlert(same, t + GIVE_UP_EPISODE_MS, 3);
  assert.equal(second.switchOff, false);
  assert.equal(countGivenUpAlert(second, t + DAY, 3).switchOff, true);
});

test("a count from the old rule (per alert, no time) starts over", () => {
  assert.deepEqual(countGivenUpAlert({ count: 2 }, 5 * DAY, 3), { count: 1, countedAt: 5 * DAY, switchOff: false });
});

test("the order key keeps webhook, kind and check apart", () => {
  assert.notEqual(webhookOrderKey("w", "status", "c"), webhookOrderKey("w", "ssl", "c"));
});

test("Teams is recognised by host: old connector, old workflow, and Power Platform", () => {
  for (const url of [
    "https://x.webhook.office.com/webhookb2/1",
    "https://prod-1.westeurope.logic.azure.com:443/workflows/1",
    "https://default0.00.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/x/triggers/manual/paths/invoke",
    "https://API.PowerPlatform.com/x",
  ]) assert.equal(isTeamsUrl(url), true, url);
  for (const url of ["https://example.com/?next=x.api.powerplatform.com", "https://notapi.powerplatform.com.evil.example/", "not a url"]) {
    assert.equal(isTeamsUrl(url), false, url);
  }
});

test("DNS record events can be stored, the one that is never sent cannot", () => {
  assert.deepEqual(
    normalizeEventList(["dns_record_changed", "dns_record_missing", "dns_resolution_failed"]),
    ["dns_record_changed", "dns_record_missing"],
  );
  assert.equal(addsDnsEvents(["website_down"]), false);
  assert.equal(addsDnsEvents(["dns_record_changed"]), true);
  assert.equal(addsDnsEvents(["dns_record_changed"], ["dns_record_changed"]), false);
});
