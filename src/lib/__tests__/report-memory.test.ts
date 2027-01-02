import test from "node:test";
import assert from "node:assert/strict";
import { lastPreset, periodFor, readMemory, storedRange, storedScope } from "../report-memory.ts";
import type { ReportChoice } from "../report-url.ts";

test("choices saved by the page before this one still work", () => {
  assert.deepEqual(readMemory('"abc"', '"24h"'), { scope: { kind: "check", id: "abc" }, period: { hours: 24 } });
  assert.deepEqual(readMemory('"all"', '"60d"'), { scope: { kind: "all" }, period: { days: 60 } });
  assert.deepEqual(readMemory('""', '"90d"'), { scope: null, period: { days: 90 } }, "the old page wrote an empty text for nothing picked");
});

test("a saved monitor without a saved range opens on 24 hours, as before", () => {
  assert.deepEqual(readMemory('"abc"', null).period, { hours: 24 });
  for (const other of [null, '"all"', '"folder:Shop"', '""']) assert.equal(readMemory(other, null).period, null, String(other));
});

test("nothing chosen, or nothing we can read, is no choice", () => {
  for (const bad of [null, "", "{", "7", "null", '{"a":1}']) assert.deepEqual(readMemory(bad, bad), { scope: null, period: null }, String(bad));
  for (const bad of ['"constructor"', '"all"', '"5d"']) assert.equal(readMemory(null, bad).period, null, bad);
});

test("every choice but own dates survives the round trip", () => {
  const scopes: NonNullable<ReportChoice["scope"]>[] = [{ kind: "all" }, { kind: "check", id: "x" }, { kind: "folder", path: "Kunder/Æbler: 1" }];
  for (const scope of scopes) assert.deepEqual(readMemory(storedScope(scope), null).scope, scope);
  const periods: ReportChoice["period"][] = [{ hours: 1 }, { hours: 24 }, { days: 7 }, { days: 30 }, { days: 60 }, { days: 90 }];
  for (const period of periods) assert.deepEqual(readMemory(null, storedRange(period)).period, period);
  assert.equal(storedRange({ from: "2026-12-01", to: "2026-12-02" }), null);
});

test("clearing own dates goes back to the last preset", () => {
  assert.deepEqual(lastPreset({ scope: null, period: null }, true), { days: 30 });
  assert.deepEqual(lastPreset({ scope: null, period: { days: 60 } }, false), { days: 60 });
  assert.deepEqual(lastPreset({ scope: null, period: { hours: 24 } }, true), { hours: 24 });
  assert.deepEqual(lastPreset({ scope: null, period: { hours: 24 } }, false), { days: 30 });
});

test("the hours give way to 30 days for several monitors and come back for one", () => {
  const memory = { scope: null, period: { hours: 24 } } as const;
  assert.deepEqual(periodFor({ hours: 24 }, memory, true, false), { days: 30 });
  assert.deepEqual(periodFor({ days: 30 }, memory, false, true), { hours: 24 });
  assert.deepEqual(periodFor({ days: 30 }, memory, true, true), { days: 30 });
  const own = { from: "2026-12-01", to: "2026-12-02" };
  assert.deepEqual(periodFor(own, memory, false, true), own);
  assert.deepEqual(periodFor({ days: 7 }, { scope: null, period: { days: 7 } }, false, true), { days: 7 });
});
