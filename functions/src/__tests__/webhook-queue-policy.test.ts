import test from "node:test";
import assert from "node:assert/strict";
import {
  countGivenUpAlert, finishedOutageTooOld, GIVE_UP_EPISODE_MS, planQueueEntry, webhookOrderKey, type WaitingAlert,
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

test("a finished outage is dropped once its UP is over 70 minutes old, a DOWN alone never", () => {
  const down = at("d", "website_down", 0);
  const up = at("u", "website_up", 10 * MIN);
  assert.equal(finishedOutageTooOld(down, [down, up], 79 * MIN), null);
  assert.equal(finishedOutageTooOld(down, [down, up], 81 * MIN), "u");
  assert.equal(finishedOutageTooOld(down, [down], 40 * HOUR), null);
  assert.equal(finishedOutageTooOld(up, [up], 40 * HOUR), null);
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
