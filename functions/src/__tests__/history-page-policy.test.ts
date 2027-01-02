import test from "node:test";
import assert from "node:assert/strict";
import { readsPageInTwoQueries, utcDaysTouched } from "../history-page-policy";

const DAY = 24 * 60 * 60 * 1000;
const noon = Date.UTC(2027, 0, 2, 12);

test("utcDaysTouched counts day partitions, not 24 hour blocks", () => {
  assert.equal(utcDaysTouched(noon - 60_000, noon), 1);
  assert.equal(utcDaysTouched(noon - DAY, noon), 2);
  assert.equal(utcDaysTouched(Date.UTC(2027, 0, 1, 23, 59), Date.UTC(2027, 0, 2, 0, 1)), 2);
  assert.equal(utcDaysTouched(noon - 30 * DAY, noon), 31);
  assert.equal(utcDaysTouched(noon, noon - DAY), 1);
});

test("one hour and 24 hours stay one query, longer periods become two", () => {
  assert.equal(readsPageInTwoQueries(noon - DAY / 24, noon, 26), false);
  assert.equal(readsPageInTwoQueries(noon - DAY, noon, 26), false);
  for (const days of [7, 30, 60, 90, 365]) assert.equal(readsPageInTwoQueries(noon - days * DAY, noon, 26), true);
});

test("a very large page is one query, whatever the period", () => {
  assert.equal(readsPageInTwoQueries(noon - 30 * DAY, noon, 101), true);
  assert.equal(readsPageInTwoQueries(noon - 30 * DAY, noon, 102), false);
});
