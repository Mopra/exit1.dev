import test from "node:test";
import assert from "node:assert/strict";

import { publicMaintenance } from "../status-page-maintenance";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Wednesday 2026-12-23, 12:00 UTC (13:00 in Copenhagen).
const NOW = Date.UTC(2026, 11, 23, 12, 0);

const recurring = (over: Record<string, unknown> = {}) => ({
  daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
  startTimeMinutes: 13 * 60,
  durationMinutes: 60,
  timezone: "Europe/Copenhagen",
  reason: "secret",
  createdAt: 1,
  ...over,
});

test("a check without maintenance fields shows nothing", () => {
  assert.deepEqual(publicMaintenance({}, NOW), { current: null, upcoming: null });
  assert.deepEqual(
    publicMaintenance({ maintenanceMode: false, maintenanceScheduledStart: null, maintenanceRecurring: null }, NOW),
    { current: null, upcoming: null },
  );
});

test("maintenance mode shows until its end", () => {
  assert.deepEqual(
    publicMaintenance({ maintenanceMode: true, maintenanceExpiresAt: NOW + HOUR }, NOW).current,
    { endsAt: NOW + HOUR },
  );
});

test("a check that runs once a day leaves maintenance at the end time, not at its next run", () => {
  // The flag is still on: the check has not run since the window ended.
  const check = {
    checkFrequency: 1440,
    maintenanceMode: true,
    maintenanceStartedAt: NOW - HOUR,
    maintenanceExpiresAt: NOW,
    lastChecked: NOW - 3 * HOUR,
  };
  assert.deepEqual(publicMaintenance(check, NOW - 1).current, { endsAt: NOW });
  assert.equal(publicMaintenance(check, NOW).current, null);
  assert.equal(publicMaintenance(check, NOW + 11 * HOUR).current, null);
});

test("a check that runs once a day shows a window it never runs in", () => {
  const check = {
    checkFrequency: 1440,
    maintenanceMode: false,
    maintenanceScheduledStart: NOW,
    maintenanceScheduledDuration: HOUR,
    lastChecked: NOW - 3 * HOUR,
  };
  assert.deepEqual(publicMaintenance(check, NOW - 1), { current: null, upcoming: { startsAt: NOW, endsAt: NOW + HOUR } });
  assert.deepEqual(publicMaintenance(check, NOW), { current: { endsAt: NOW + HOUR }, upcoming: null });
  assert.deepEqual(publicMaintenance(check, NOW + HOUR), { current: null, upcoming: null });
});

test("a flag left over from an old window does not hide a new one", () => {
  const check = { maintenanceMode: true, maintenanceExpiresAt: NOW - DAY, maintenanceRecurring: recurring() };
  assert.deepEqual(publicMaintenance(check, NOW).current, { endsAt: NOW + HOUR });
});

test("maintenance without an end time lasts until the flag is cleared", () => {
  assert.deepEqual(publicMaintenance({ maintenanceMode: true }, NOW).current, { endsAt: null });
});

test("a paused check shows no maintenance", () => {
  assert.deepEqual(
    publicMaintenance({ disabled: true, maintenanceMode: true, maintenanceRecurring: recurring() }, NOW),
    { current: null, upcoming: null },
  );
});

test("the reason never leaves", () => {
  const out = publicMaintenance({
    maintenanceMode: true,
    maintenanceReason: "secret",
    maintenanceExpiresAt: NOW + HOUR,
    maintenanceScheduledStart: NOW + DAY,
    maintenanceScheduledDuration: HOUR,
    maintenanceScheduledReason: "secret",
    maintenanceRecurring: recurring(),
  }, NOW);
  assert.ok(!JSON.stringify(out).includes("secret"));
});

test("a one-off window is announced however far ahead it is", () => {
  const check = { maintenanceScheduledStart: NOW + 40 * DAY, maintenanceScheduledDuration: HOUR };
  assert.deepEqual(publicMaintenance(check, NOW), {
    current: null,
    upcoming: { startsAt: NOW + 40 * DAY, endsAt: NOW + 40 * DAY + HOUR },
  });
});

test("a one-off window that is over shows nothing", () => {
  const check = { maintenanceScheduledStart: NOW - 2 * HOUR, maintenanceScheduledDuration: HOUR };
  assert.deepEqual(publicMaintenance(check, NOW), { current: null, upcoming: null });
});

test("a recurring window follows its own time zone", () => {
  // 13:00 in Copenhagen is 12:00 UTC: it opens exactly now.
  assert.deepEqual(publicMaintenance({ maintenanceRecurring: recurring() }, NOW).current, { endsAt: NOW + HOUR });
  assert.deepEqual(
    publicMaintenance({ maintenanceRecurring: recurring() }, NOW - MIN),
    { current: null, upcoming: { startsAt: NOW, endsAt: NOW + HOUR } },
  );
});

test("a recurring window ended early stays ended", () => {
  const check = {
    maintenanceMode: false,
    maintenanceRecurring: recurring(),
    maintenanceRecurringActiveUntil: NOW + HOUR,
  };
  assert.equal(publicMaintenance(check, NOW + 10 * MIN).current, null);
});

test("a recurring window across midnight belongs to the day it started", () => {
  // Tuesday 23:30 UTC for two hours, looked at on Wednesday 00:30.
  const rule = recurring({ daysOfWeek: [2], startTimeMinutes: 23 * 60 + 30, durationMinutes: 120, timezone: "UTC" });
  const now = Date.UTC(2026, 11, 23, 0, 30);
  assert.deepEqual(publicMaintenance({ maintenanceRecurring: rule }, now).current, { endsAt: now + HOUR });
  assert.equal(publicMaintenance({ maintenanceRecurring: rule }, now + DAY).current, null);
});

test("the next recurring window is announced one day ahead, not a week", () => {
  // Fridays 12:00 UTC.
  const rule = recurring({ daysOfWeek: [5], startTimeMinutes: 12 * 60, timezone: "UTC" });
  const friday = NOW + 2 * DAY;
  assert.equal(publicMaintenance({ maintenanceRecurring: rule }, NOW).upcoming, null);
  assert.deepEqual(
    publicMaintenance({ maintenanceRecurring: rule }, friday - DAY).upcoming,
    { startsAt: friday, endsAt: friday + HOUR },
  );
});

test("the earliest of a one-off and a recurring window is the next one", () => {
  const check = {
    maintenanceMode: true,
    maintenanceExpiresAt: NOW + 10 * MIN,
    maintenanceScheduledStart: NOW + 2 * HOUR,
    maintenanceScheduledDuration: HOUR,
    maintenanceRecurring: recurring({ startTimeMinutes: 14 * 60 }),
  };
  assert.deepEqual(publicMaintenance(check, NOW).upcoming, { startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR });
});

test("broken data shows nothing instead of failing the page", () => {
  assert.deepEqual(
    publicMaintenance({ maintenanceRecurring: recurring({ timezone: "Mars/Base" }) }, NOW),
    { current: null, upcoming: null },
  );
  assert.deepEqual(publicMaintenance({ maintenanceRecurring: { daysOfWeek: "x" } }, NOW), { current: null, upcoming: null });
});

test("a recurring window keeps its local start time when the clocks change", () => {
  // 03:30 in Copenhagen, before and after the clocks go back on 2026-10-25.
  const rule = recurring({ startTimeMinutes: 3 * 60 + 30 });
  const next = (now: number) => publicMaintenance({ maintenanceRecurring: rule }, now).upcoming?.startsAt;
  assert.equal(next(Date.UTC(2026, 9, 24, 0, 0)), Date.UTC(2026, 9, 24, 1, 30));
  assert.equal(next(Date.UTC(2026, 9, 25, 0, 0)), Date.UTC(2026, 9, 25, 2, 30));
  // And across the change to summer time on 2027-03-28.
  assert.equal(next(Date.UTC(2027, 2, 27, 0, 0)), Date.UTC(2027, 2, 27, 2, 30));
  assert.equal(next(Date.UTC(2027, 2, 28, 0, 0)), Date.UTC(2027, 2, 28, 1, 30));
});
