import test from "node:test";
import assert from "node:assert/strict";
import { addDays, countDays, readReportChoice, writeReportChoice, type ReportChoice } from "../report-url.ts";

const TODAY = "2026-12-31";
const read = (search: string) => readReportChoice(new URLSearchParams(search), TODAY);
const write = (search: string, choice: ReportChoice) => writeReportChoice(new URLSearchParams(search), choice).toString();

test("an empty address is all monitors and 30 days", () => {
  assert.deepEqual(read(""), { scope: { kind: "all" }, period: { days: 30 } });
});

test("every choice survives the round trip", () => {
  const scopes: ReportChoice["scope"][] = [{ kind: "all" }, { kind: "check", id: "a&b=1" }, { kind: "folder", path: "Kunder/Æbler & pærer" }];
  const periods: ReportChoice["period"][] = [{ days: 7 }, { days: 30 }, { days: 90 }, { from: "2026-11-01", to: "2026-11-30" }];
  for (const scope of scopes) for (const period of periods) assert.deepEqual(read(write("", { scope, period })), { scope, period });
});

test("the link from a client report opens that check", () => {
  assert.deepEqual(read(`check=${encodeURIComponent("abc 1")}`).scope, { kind: "check", id: "abc 1" });
});

test("a new choice replaces the old one and keeps foreign keys", () => {
  assert.equal(write("check=a&days=7&utm=x", { scope: { kind: "folder", path: "Shop" }, period: { days: 30 } }), "utm=x&folder=Shop");
});

test("check wins over folder, dates win over days", () => {
  assert.deepEqual(read("folder=F&check=c&days=7&from=2026-12-01&to=2026-12-02"), { scope: { kind: "check", id: "c" }, period: { from: "2026-12-01", to: "2026-12-02" } });
});

test("impossible periods fall back", () => {
  for (const search of [
    "days=60", "days=x", "from=2026-12-01", "from=2026-12-05&to=2026-12-01", "from=2026-02-30&to=2026-03-02",
    "from=2026-10-02&to=2026-12-31", "from=2027-01-01&to=2027-01-02", "from=1&to=2",
  ]) assert.deepEqual(read(search).period, { days: 30 }, search);
  assert.deepEqual(read("from=2026-10-03&to=2026-12-31").period, { from: "2026-10-03", to: "2026-12-31" });
});

test("an end after today becomes today", () => {
  assert.deepEqual(read("from=2026-12-20&to=2027-01-20").period, { from: "2026-12-20", to: TODAY });
});

test("day arithmetic crosses months, years and clock changes", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-30", -1), "2026-03-29");
  assert.equal(countDays("2026-10-24", "2026-10-26"), 3);
  assert.equal(countDays("2026-12-31", "2026-12-31"), 1);
});
