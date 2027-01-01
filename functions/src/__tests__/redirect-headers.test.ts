import test from "node:test";
import assert from "node:assert/strict";
import http from "http";

import { checkRestEndpoint } from "../check-utils";
import { CONFIG } from "../config";
import { keepsCustomHeaders } from "../redirect-headers-policy";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import type { Website } from "../types";

// These tests probe servers on loopback, which the SSRF guard refuses in production.
setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1");

test("custom headers stay on the same site, and go along from http to https", () => {
  for (const [from, to, keeps] of [
    ["https://a.test/x", "https://a.test/y", true],
    ["https://a.test/", "https://a.test:443/", true],
    ["http://a.test/", "https://a.test/", true],
    ["http://A.test/", "https://a.test/", true],
    ["https://a.test/", "http://a.test/", false],
    ["https://a.test/", "https://b.test/", false],
    ["https://a.test/", "https://www.a.test/", false],
    ["http://a.test/", "https://b.test/", false],
    ["https://a.test/", "https://a.test:8443/", false],
    ["http://a.test:8080/", "https://a.test/", false],
    ["http://a.test/", "https://a.test:8443/", false],
    ["http://a.test:8080/", "https://a.test:8080/", false],
  ] as const) {
    assert.equal(keepsCustomHeaders(from, to), keeps, `${from} to ${to}`);
  }
});

type Seen = { path: string; method?: string; headers: http.IncomingHttpHeaders; body: string };

const startServer = (answer: (path: string, res: http.ServerResponse) => void) =>
  new Promise<{ url: string; seen: Seen[]; close: () => void }>((resolve) => {
    const seen: Seen[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ path: req.url ?? "", method: req.method, headers: req.headers, body });
        answer(req.url ?? "", res);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => server.close() });
    });
  });

const redirect = (res: http.ServerResponse, to: string, code = 302) => {
  res.writeHead(code, { location: to });
  res.end();
};

const site = (url: string, extra: Partial<Website> = {}): Website => ({
  id: "c", userId: "u", name: "Site", url, consecutiveFailures: 0, consecutiveSuccesses: 0, maxRedirects: 5,
  requestHeaders: { Authorization: "Bearer secret", "X-Api-Key": "key", "User-Agent": "custom" },
  cacheControlNoCache: true,
  sslCertificate: { valid: true, lastChecked: Date.now() },
  ...extra,
}) as Website;

const custom = (s: Seen) => [s.headers.authorization, s.headers["x-api-key"]];

test("same origin: every hop gets the custom headers", async () => {
  const a = await startServer((path, res) => path === "/end" ? res.end("ok") : redirect(res, "/end"));
  try {
    const result = await checkRestEndpoint(site(`${a.url}/start`));
    assert.equal(result.status, "online", result.error);
    assert.deepEqual(a.seen.map((s) => s.path), ["/start", "/end"]);
    for (const s of a.seen) assert.deepEqual(custom(s), ["Bearer secret", "key"]);
  } finally {
    a.close();
  }
});

test("another origin: no custom header on that hop, nor after it comes back; our own stay", async () => {
  const b = await startServer((_path, res) => redirect(res, `${a.url}/end`));
  const a = await startServer((path, res) => path === "/end" ? res.end("ok") : redirect(res, b.url));
  try {
    const result = await checkRestEndpoint(site(`${a.url}/start`));
    assert.equal(result.status, "online", result.error);
    assert.deepEqual(custom(a.seen[0]), ["Bearer secret", "key"]);
    for (const s of [b.seen[0], a.seen[1]]) {
      assert.deepEqual(custom(s), [undefined, undefined]);
      assert.equal(s.headers["user-agent"], CONFIG.USER_AGENT);
      assert.equal(s.headers["cache-control"], "no-cache");
    }
  } finally {
    a.close();
    b.close();
  }
});

test("the extra request for a block page after another origin has no custom headers either", async () => {
  const b = await startServer((_path, res) => {
    res.writeHead(403, { server: "cloudflare" });
    res.end("plain 403");
  });
  const a = await startServer((_path, res) => redirect(res, b.url));
  try {
    await checkRestEndpoint(site(a.url));
    assert.equal(b.seen.length, 2);
    for (const s of b.seen) assert.deepEqual(custom(s), [undefined, undefined]);
  } finally {
    a.close();
    b.close();
  }
});

test("the request body goes to no hop, also not with 307 and 308", async () => {
  for (const code of [302, 307, 308]) {
    const b = await startServer((_path, res) => res.end("ok"));
    const a = await startServer((_path, res) => redirect(res, b.url, code));
    try {
      await checkRestEndpoint(site(a.url, { type: "rest_endpoint", httpMethod: "POST", requestBody: '{"secret":1}' }));
      assert.equal(a.seen[0].body, '{"secret":1}');
      assert.deepEqual([b.seen[0].method, b.seen[0].body], ["GET", ""]);
    } finally {
      a.close();
      b.close();
    }
  }
});
