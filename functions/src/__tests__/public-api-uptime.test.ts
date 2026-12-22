import test from "node:test";
import assert from "node:assert/strict";

import { UPTIME_RETRY_TTL_MS } from "../time-weighted-uptime-sql";
import { parseIncludeParam, UptimeCache, UPTIME_24H_TTL_MS, UPTIME_30D_TTL_MS, type Window24h } from "../public-api-uptime";

test("parseIncludeParam accepts uptime and rejects unknown options", () => {
  assert.deepEqual([...parseIncludeParam("uptime")], ["uptime"]);
  assert.deepEqual([...parseIncludeParam(" uptime, ")], ["uptime"]);
  assert.equal(parseIncludeParam(undefined).size, 0);
  assert.equal(parseIncludeParam("").size, 0);
  assert.throws(() => parseIncludeParam("uptime,stats"), /Invalid include: stats/);
});

function fakeFetchers() {
  const calls = { h24: [] as string[][], d30: [] as string[][] };
  return {
    calls,
    fetchers: {
      fetch24h: async (ids: string[]) => {
        calls.h24.push(ids);
        const m = new Map<string, Window24h>();
        if (ids.includes("a")) m.set("a", { uptime: 99.98765, avgResponseTime: 123.6 });
        return m;
      },
      fetch30d: async (ids: string[]) => {
        calls.d30.push(ids);
        const m = new Map<string, number>();
        if (ids.includes("a")) m.set("a", 100);
        return { uptime: m, incomplete: new Set<string>() };
      },
    },
  };
}

test("UptimeCache rounds, reports missing data as null, and fetches only misses", async () => {
  let now = 1_000_000;
  const cache = new UptimeCache(() => now);
  const { calls, fetchers } = fakeFetchers();

  const first = await cache.lookup("u1", ["a", "b"], fetchers);
  assert.deepEqual(first.get("a"), { uptime24h: 99.987, uptime30d: 100, avgResponseTime24h: 124 });
  assert.deepEqual(first.get("b"), { uptime24h: null, uptime30d: null, avgResponseTime24h: null });

  // Within both TTLs: no fetch at all, same answers (nulls are cached too).
  const again = await cache.lookup("u1", ["a", "b"], fetchers);
  assert.equal(calls.h24.length, 1);
  assert.equal(calls.d30.length, 1);
  assert.deepEqual(again.get("a"), first.get("a"));

  // Past the 24h TTL only: the 30d figure comes from cache.
  now += UPTIME_24H_TTL_MS + 1;
  await cache.lookup("u1", ["a", "b", "c"], fetchers);
  assert.deepEqual(calls.h24[1], ["a", "b", "c"]);
  assert.deepEqual(calls.d30[1], ["c"]);

  now += UPTIME_30D_TTL_MS;
  await cache.lookup("u1", ["a"], fetchers);
  assert.deepEqual(calls.d30[2], ["a"]);
});

test("uptime is rounded down to three decimals, and only a true 100 reads as 100", async () => {
  const cases: Array<[number, number]> = [
    [100, 100],
    [99.9996, 99.999],
    [100 - 1e-12, 99.999],
    [99.99657862211032, 99.996],
    [0, 0],
  ];
  // Values that already have three decimals must come back unchanged, whatever
  // v * 1000 gives in floating point.
  for (let i = 1; i < 100_000; i += 7) cases.push([i / 1000, i / 1000]);
  const values = new Map(cases.map(([value], i) => [`c${i}`, value]));
  const out = await new UptimeCache(() => 0).lookup("u1", [...values.keys()], {
    fetch24h: async () => new Map([...values].map(([id, uptime]) => [id, { uptime, avgResponseTime: null }])),
    fetch30d: async () => ({ uptime: values, incomplete: new Set() }),
  });
  cases.forEach(([value, expected], i) => {
    assert.equal(out.get(`c${i}`)?.uptime30d, expected, `uptime30d of ${value}`);
    assert.equal(out.get(`c${i}`)?.uptime24h, expected, `uptime24h of ${value}`);
  });
});

test("UptimeCache keys by user, so one user's figures never answer another's", async () => {
  const cache = new UptimeCache(() => 0);
  const { calls, fetchers } = fakeFetchers();
  await cache.lookup("u1", ["a"], fetchers);
  await cache.lookup("u2", ["a"], fetchers);
  assert.equal(calls.h24.length, 2);
});

test("a failed 30d lookup is retried after a minute, not after the hour, and only for its checks", async () => {
  let now = 0;
  const cache = new UptimeCache(() => now);
  const { calls, fetchers } = fakeFetchers();
  let failing = true;
  const flaky = {
    ...fetchers,
    fetch30d: async (ids: string[]) => {
      calls.d30.push(ids);
      const known = ids.filter((id) => id === "a" || !failing);
      return { uptime: new Map(known.map((id) => [id, 99.5])), incomplete: new Set(ids.filter((id) => !known.includes(id))) };
    },
  };
  assert.equal((await cache.lookup("u1", ["a", "b"], flaky)).get("b")?.uptime30d, null);
  now += UPTIME_RETRY_TTL_MS - 1;
  await cache.lookup("u1", ["a", "b"], flaky);
  assert.equal(calls.d30.length, 1);

  failing = false;
  now += 2;
  const healed = await cache.lookup("u1", ["a", "b"], flaky);
  assert.deepEqual(calls.d30[1], ["b"]);
  assert.equal(healed.get("b")?.uptime30d, 99.5);
  // The 24h scan is not repeated because of it.
  assert.equal(calls.h24.length, 1);
});

test("UptimeCache does not cache a failed fetch", async () => {
  const cache = new UptimeCache(() => 0);
  const { calls, fetchers } = fakeFetchers();
  await assert.rejects(cache.lookup("u1", ["a"], { ...fetchers, fetch24h: async () => { throw new Error("bq"); } }));
  await cache.lookup("u1", ["a"], fetchers);
  assert.equal(calls.h24.length, 1);
});

test("a poller on a 5 min 3 s cycle reuses the 24h figure instead of re-scanning every call", async () => {
  let now = 0;
  const cache = new UptimeCache(() => now);
  const { calls, fetchers } = fakeFetchers();
  const pollMs = 5 * 60 * 1000 + 3000;
  for (let i = 0; i < 12; i++) {
    await cache.lookup("u1", ["a"], fetchers);
    now += pollMs;
  }
  // 12 polls span ~60 min: a 15 min TTL means one fetch per ~3 polls, not one per poll.
  assert.ok(calls.h24.length <= 4, `expected <= 4 fetches, got ${calls.h24.length}`);
});
