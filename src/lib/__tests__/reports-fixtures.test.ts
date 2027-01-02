import test from "node:test";
import assert from "node:assert/strict";
import type { VerdictPart } from "../reports/model-types";
import {
  fiftyMonitors, manyMonitors, oddMonitors, reportFixtures, sixMonitors, type ReportFixture,
} from "../reports/__fixtures__/reports.ts";

const MIN = 60_000;
const text = (parts: VerdictPart[]): string => parts.map((p) => p.text).join("");

function assertConsistent(name: string, { report, checks, model }: ReportFixture): void {
  assert.equal(report.dayStartsMs.length, report.days.length + 1, name);
  assert.equal(report.dayStartsMs[0], report.historyStartMs, name);
  report.dayStartsMs.slice(1).forEach((ms, i) => {
    const hours = (ms - report.dayStartsMs[i]) / (60 * MIN);
    assert.ok(hours >= 23 && hours <= 25, `${name}: ${report.days[i]} has ${hours} hours`);
  });
  const through = report.dataThroughMs - report.historyStartMs;
  for (const [id, data] of Object.entries(report.checks)) {
    assert.ok(checks.some((c) => c.id === id), `${name}: ${id} has no check`);
    let end = 0;
    for (const [, from, to] of data.spans) {
      assert.ok(from >= end && to > from && to <= through, `${name}: spans of ${id}`);
      end = to;
    }
    for (const o of data.outages ?? []) assert.ok(data.spans.some((s) => s[0] === "d" && s[1] === o.start), `${name}: facts of ${id}`);
  }
  assert.equal(model.attention.length + model.middle.length + model.quiet.length, model.rows.length, name);
  const inEvents = model.events.flatMap((e) => e.outages.map((o) => o.id)).sort();
  assert.deepEqual(inEvents, model.rows.flatMap((r) => r.outages.map((o) => o.id)).sort(), name);
  for (const r of model.rows) {
    assert.equal(r.cells.length, model.period.n, name);
    assert.equal(r.cells[0].index, model.period.from, name);
    assert.equal(r.downMs, r.cells.reduce((s, c) => s + c.downMs, 0), name);
  }
}

test("every fixture agrees with itself", () => {
  for (const [name, f] of Object.entries(reportFixtures)) assertConsistent(name, f);
  assertConsistent("six in Copenhagen", sixMonitors({ days: 90, timeZone: "Europe/Copenhagen", r2: true }));
  assertConsistent("fifty, a week", fiftyMonitors({ days: 7 }));
  const many = manyMonitors(1000, { r2: true });
  assertConsistent("1,000", many);
  assert.equal(many.model.rows.length, 1000);
});

test("the three prototype states keep the prototype's numbers", () => {
  const { one, six, fifty } = reportFixtures;
  assert.equal(text(one.model.headline), "Northside Bakery had a clean month.");
  assert.equal(text(six.model.headline), "3 of 6 monitors had a clean month. Shop, Website and API went down together on 17 Dec, for up to 42 min.");
  assert.equal(text(six.model.sub), "All down time added up is about 2 h 6 min, 39 min more than in the 30 days before.");
  assert.equal(text(fifty.model.headline), "42 of 50 sites had a clean month. Fjord Kitchens was down longest, about 3 h 10 min.");
});

test("what the fixtures promise the cards", () => {
  const { oneR2, sixR2, fiftyR2, odd } = reportFixtures;
  const look = (f: ReportFixture) => f.model.attention.map((r) => `${r.check.name}: ${r.attention.map((a) => a.text).join(", ")}`);
  const know = (f: ReportFixture) => f.model.worthKnowing.map((w) => w.text);
  assert.deepEqual([look(oneR2), know(oneR2)], [[], []]);
  assert.deepEqual(look(sixR2), ["Customer portal: Certificate expires in 9 days, on 9 Jan, Slower since about 14 Dec"]);
  assert.deepEqual(know(sixR2), [
    "Customer portal: certificate expires in 9 days", "Customer portal got slower: 765 ms, was 419 ms", "4 alarms held back. The second region got a good answer, so no alert was sent.",
  ]);
  assert.deepEqual(look(fiftyR2), [
    "Ridge Outdoor: Certificate expires in 6 days, on 6 Jan",
    "Northgate Vets: Has blocked our checks since 22 Dec, so we cannot say if it was up",
    "Fjord Kitchens: Down about 3 h 10 min on 19 Dec: certificate expired",
    "Lakeside Dental: Went down 6 times: mostly server error (500)",
    "Copper Lane Jewelry: Slower since about 10 Dec",
  ]);
  assert.equal(text(odd.model.headline), "Checkout is down right now.");
  assert.equal(odd.model.attention[0].attention[0].text, "Down now, since 13:32");
  assert.deepEqual([fiftyR2.model.attention.length, fiftyR2.model.middle.length, fiftyR2.model.quiet.length], [5, 5, 40]);
});

test("R2 only adds: without its fields the report is the same", () => {
  for (const [r1, r2] of [["one", "oneR2"], ["six", "sixR2"], ["fifty", "fiftyR2"], ["odd", "oddR2"]] as const) {
    const plain = structuredClone(reportFixtures[r2].report);
    delete plain.factsThroughMs;
    for (const c of Object.values(plain.checks)) {
      delete c.outages;
      delete c.held;
      delete c.speed;
    }
    assert.deepEqual(plain, reportFixtures[r1].report);
  }
});

test("the special cases are in there", () => {
  const { model, report } = oddMonitors();
  const row = (id: string) => model.rows.find((r) => r.check.id === id)!;
  assert.equal(row("checkout").outages[0].ongoing, true);
  assert.equal(report.checks.blog, undefined);
  assert.equal(row("blog").status, "unmeasured");
  assert.equal(row("jobs").status, "new");
  assert.ok(row("campaign").cells.some((c) => c.fresh));
  assert.ok(row("partner").cells.some((c) => c.state === "b"));
  assert.ok(row("backup").cells.some((c) => c.state === "m"));
  assert.ok(row("backup").cells.some((c) => c.state === "o"));
  assert.ok(model.comingUp.some((i) => i.kind === "domain") && model.comingUp.some((i) => i.kind === "certificate"));
  assert.equal(model.previous, null);
  assert.equal(sixMonitors({ scope: { kind: "check", id: "shop" } }).model.events[0].hidden, 2);
});
