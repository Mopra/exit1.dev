import test from "node:test";
import assert from "node:assert/strict";

import { FixedWindowRateLimiter, applyRateLimitHeaders } from "../rate-limit";

test("FixedWindowRateLimiter enforces limit and provides Retry-After/RateLimit headers", () => {
  const limiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 100 });

  const resHeaders: Record<string, string> = {};
  const res = {
    setHeader: (k: string, v: string) => {
      resHeaders[k] = v;
    },
  };

  const now = 1_700_000_000_000; // fixed timestamp
  const key = "key:test";

  const first = limiter.consume(key, 2, now);
  assert.equal(first.allowed, true);
  applyRateLimitHeaders(res, first);
  assert.equal(resHeaders["RateLimit-Limit"], "2");
  assert.equal(resHeaders["RateLimit-Remaining"], "1");
  assert.ok(Number(resHeaders["RateLimit-Reset"]) > 0);

  const second = limiter.consume(key, 2, now + 1);
  assert.equal(second.allowed, true);

  const third = limiter.consume(key, 2, now + 2);
  assert.equal(third.allowed, false);
  applyRateLimitHeaders(res, third);
  assert.equal(resHeaders["RateLimit-Remaining"], "0");
  assert.ok(Number(resHeaders["Retry-After"]) >= 1);
});


import { getClientIp, isTrustedProxyAddress, resetTrustedProxiesForTests } from "../rate-limit";

const xff = (value: string) => ({ headers: { "x-forwarded-for": value } });

test("getClientIp: a direct call uses the entry Google appended, not the forged one", () => {
  assert.equal(getClientIp(xff("203.0.113.9")), "203.0.113.9");
  assert.equal(getClientIp(xff("1.1.1.1, 203.0.113.9")), "203.0.113.9");
  assert.equal(getClientIp(xff("1.1.1.1, 2.2.2.2, 2a02:aa1::17")), "2a02:aa1::17");
});

test("getClientIp: through Hosting the proxy hop is skipped, never used as the client", () => {
  assert.equal(getClientIp(xff("203.0.113.9, 66.249.83.10")), "203.0.113.9");
  assert.equal(getClientIp(xff("203.0.113.9, 151.101.1.20, 74.125.210.3")), "203.0.113.9");
  // A forged entry left of the real client changes nothing.
  assert.equal(getClientIp(xff("9.9.9.9, 203.0.113.9, 142.250.1.1")), "203.0.113.9");
  // Two visitors behind the same proxy stay two keys.
  assert.notEqual(
    getClientIp(xff("203.0.113.9, 192.178.4.4")),
    getClientIp(xff("198.51.100.7, 192.178.4.4")),
  );
});

test("getClientIp: private hops and odd formats", () => {
  assert.equal(getClientIp(xff("203.0.113.9, 10.0.0.4, 169.254.1.1")), "203.0.113.9");
  assert.equal(getClientIp(xff("203.0.113.9, ::ffff:74.125.1.1")), "203.0.113.9");
  assert.equal(getClientIp(xff("203.0.113.9, [fe80::1]:443")), "203.0.113.9");
  // All hops ours: fall back to the outermost.
  assert.equal(getClientIp(xff("66.249.70.1, 66.249.83.10")), "66.249.70.1");
  assert.equal(getClientIp({ headers: {}, ip: "127.0.0.1" }), "127.0.0.1");
  assert.equal(getClientIp({ headers: { "x-forwarded-for": ["8.8.4.4, 203.0.113.9"] } }), "203.0.113.9");
});

test("isTrustedProxyAddress: ranges, and TRUSTED_PROXY_CIDRS extends them", () => {
  assert.equal(isTrustedProxyAddress("74.125.0.1"), true);
  assert.equal(isTrustedProxyAddress("74.126.0.1"), false);
  assert.equal(isTrustedProxyAddress("2a04:4e42:200::1"), true);
  assert.equal(isTrustedProxyAddress("2600:1900::1"), false);
  assert.equal(isTrustedProxyAddress("not an ip"), false);
  assert.equal(isTrustedProxyAddress("203.0.113.9"), false);
  process.env.TRUSTED_PROXY_CIDRS = "203.0.113.0/24, 2001:db8::/32";
  resetTrustedProxiesForTests();
  try {
    assert.equal(isTrustedProxyAddress("203.0.113.9"), true);
    assert.equal(isTrustedProxyAddress("2001:db8:1::5"), true);
  } finally {
    delete process.env.TRUSTED_PROXY_CIDRS;
    resetTrustedProxiesForTests();
  }
});
