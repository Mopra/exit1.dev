import test from "node:test";
import assert from "node:assert/strict";
import http from "http";

import { checkRestEndpoint, performHttpRequest } from "../check-utils";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import type { Website } from "../types";

// These tests probe servers on loopback, which the SSRF guard refuses in production.
setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1" || ip === "::1");

const startServer = (handler: http.RequestListener): Promise<{ port: number; close: () => void }> =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ port, close: () => server.close() });
    });
  });

const makeWebsite = (port: number, responseValidation: Website["responseValidation"]): Website => ({
  id: "test-check",
  userId: "test-user",
  name: "Test Site",
  url: `http://127.0.0.1:${port}`,
  consecutiveFailures: 0,
  consecutiveSuccesses: 0,
  // Fresh SSL cache so the test never opens outbound security lookups.
  sslCertificate: { valid: true, lastChecked: Date.now() },
  responseValidation,
});

test("jsonPath assertion failure marks the check offline and captures the body", async () => {
  const body = JSON.stringify({ status: "degraded", model: "gpt-x" });
  const { port, close } = await startServer((req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(body);
  });

  try {
    const result = await checkRestEndpoint(
      makeWebsite(port, { jsonPath: "$.status", jsonPathOperator: "equals", expectedValue: "ok" })
    );
    assert.equal(result.status, "offline");
    assert.match(result.error ?? "", /JSONPath \$\.status expected/);
    assert.equal(result.responseBodySample, body);
  } finally {
    close();
  }
});

test("jsonPath assertion success keeps the check online with no body sample", async () => {
  const { port, close } = await startServer((req, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ status: "ok" }));
  });

  try {
    const result = await checkRestEndpoint(
      makeWebsite(port, { jsonPath: "$.status", jsonPathOperator: "equals", expectedValue: "ok" })
    );
    assert.equal(result.status, "online");
    assert.equal(result.error, undefined);
    assert.equal(result.responseBodySample, undefined);
  } finally {
    close();
  }
});

test("non-JSON body fails a configured jsonPath assertion with a clear reason", async () => {
  const { port, close } = await startServer((req, res) => {
    res.statusCode = 200;
    res.end("<html>not json</html>");
  });

  try {
    const result = await checkRestEndpoint(
      makeWebsite(port, { jsonPath: "$.status", jsonPathOperator: "exists" })
    );
    assert.equal(result.status, "offline");
    assert.match(result.error ?? "", /not valid JSON/);
    assert.equal(result.responseBodySample, "<html>not json</html>");
  } finally {
    close();
  }
});

test("containsText failure captures the body sample; body spanning chunks still matches", async () => {
  // Send the body in two chunks with a flush in between — the old
  // first-chunk-only reader would have missed text in the second chunk.
  const { port, close } = await startServer((req, res) => {
    res.statusCode = 200;
    res.write("<html><head><title>shop</title></head>");
    setTimeout(() => {
      res.end("<body>checkout button</body></html>");
    }, 20);
  });

  try {
    const miss = await checkRestEndpoint(makeWebsite(port, { containsText: ["basket"] }));
    assert.equal(miss.status, "offline");
    assert.match(miss.error ?? "", /did not contain expected text/);
    assert.ok(miss.responseBodySample?.includes("<title>shop</title>"));

    const hit = await checkRestEndpoint(makeWebsite(port, { containsText: ["checkout button"] }));
    assert.equal(hit.status, "online");
    assert.equal(hit.responseBodySample, undefined);
  } finally {
    close();
  }
});

const serveBody = (body: string | Buffer, status = 200) => startServer((req, res) => {
  res.statusCode = status;
  res.end(body);
});
const jsonOfBytes = (bytes: number, filler = "x"): string => {
  const shell = Buffer.byteLength(JSON.stringify({ list: "", success: 1 }));
  const room = bytes - shell;
  const size = Buffer.byteLength(filler);
  const json = JSON.stringify({ list: filler.repeat(Math.floor(room / size)) + "x".repeat(room % size), success: 1 });
  assert.equal(Buffer.byteLength(json), bytes);
  return json;
};
const SUCCESS = { jsonPath: "$.success", jsonPathOperator: "equals", expectedValue: "1" } as const;

test("JSON of 8,526 bytes passes, also with non Latin text", async () => {
  for (const filler of ["x", "\u5168"]) {
    const { port, close } = await serveBody(jsonOfBytes(8526, filler));
    try {
      const result = await checkRestEndpoint(makeWebsite(port, SUCCESS));
      assert.equal(result.status, "online", result.error);
      assert.equal(result.responseBodySample, undefined);
    } finally {
      close();
    }
  }
});

test("a body of exactly 64 KB is read whole", async () => {
  const { port, close } = await serveBody(jsonOfBytes(65536));
  try {
    assert.equal((await checkRestEndpoint(makeWebsite(port, SUCCESS))).status, "online");
  } finally {
    close();
  }
});

test("JSON over 64 KB says what was read, not that it is invalid, and stores only 8 KB", async () => {
  for (const filler of ["x", "\u5168"]) {
    const { port, close } = await serveBody(jsonOfBytes(65537, filler));
    try {
      const result = await checkRestEndpoint(makeWebsite(port, SUCCESS));
      assert.equal(result.status, "offline");
      assert.match(result.error ?? "", /only the first 65536 bytes/);
      assert.doesNotMatch(result.error ?? "", /not valid/);
      assert.ok((result.error ?? "").length < 200);
      for (const kept of [result.responseBodySample, result.responseBody]) {
        // A character cut in half becomes one replacement character of 3 bytes.
        assert.ok(Buffer.byteLength(kept ?? "") > 8000 && Buffer.byteLength(kept ?? "") <= 8194);
      }
    } finally {
      close();
    }
  }
});

test("a failed rule on a long body keeps only the first 8 KB of it", async () => {
  const body = jsonOfBytes(30_000);
  const { port, close } = await serveBody(body);
  try {
    const result = await checkRestEndpoint(makeWebsite(port, { ...SUCCESS, expectedValue: "2" }));
    assert.equal(result.status, "offline");
    assert.equal(result.responseBodySample, body.slice(0, 8192));
    assert.equal(result.responseBody, body.slice(0, 8192));
  } finally {
    close();
  }
});

test("text past 8 KB is found, and forbidden text past 8 KB is seen", async () => {
  const { port, close } = await serveBody(`${"x".repeat(20_000)}footer`);
  try {
    assert.equal((await checkRestEndpoint(makeWebsite(port, { containsText: ["footer"] }))).status, "online");
    assert.equal((await checkRestEndpoint(makeWebsite(port, { notContainsText: ["footer"] }))).status, "offline");
  } finally {
    close();
  }
});

test("without a limit of its own a request reads 8 KB", async () => {
  const { port, close } = await serveBody("x".repeat(100_000));
  try {
    const request = { url: `http://127.0.0.1:${port}`, method: "GET", headers: {}, useRange: false, readBody: true, totalTimeoutMs: 5000 };
    const plain = await performHttpRequest(request);
    assert.equal(plain.body?.length, 8192);
    assert.equal(plain.bodyCutAtBytes, 8192);
    const long = await performHttpRequest({ ...request, maxBodyBytes: 65536 });
    assert.equal(long.body?.length, 65536);
    assert.equal(long.bodySnippet?.length, 8192);
  } finally {
    close();
  }
});

test("a check without a rule reads no body, and only 8 KB when a block page is suspected", async () => {
  // The block text sits past 8 KB, so finding it would mean more was read.
  const { port, close } = await startServer((req, res) => {
    res.statusCode = 403;
    res.setHeader("server", "cloudflare");
    res.end(`${"x".repeat(9000)}sorry, you have been blocked`);
  });
  try {
    for (const rule of [undefined, { containsText: [] }, { containsText: ["blocked"] }]) {
      const result = await checkRestEndpoint({ ...makeWebsite(port, rule), expectedStatusCodes: [403] });
      assert.equal(result.status, "online", result.error);
    }
  } finally {
    close();
  }
});

test("a response that stalls or breaks after 8 KB is judged on what came in", async () => {
  for (const breaks of [false, true]) {
    const { port, close } = await startServer((req, res) => {
      res.write(`needle${"x".repeat(10_000)}`);
      if (breaks) setTimeout(() => res.socket?.resetAndDestroy(), 50);
    });
    try {
      // 1.05 s in total for this interval, so the stall must not become a timeout.
      const website = { ...makeWebsite(port, { containsText: ["needle"] }), checkFrequency: 0.025 };
      const result = await checkRestEndpoint(website);
      assert.equal(result.status, "online", result.error);
      assert.ok(result.responseTime < 500, `response time ${result.responseTime} counts the rest of the body`);
      const json = await checkRestEndpoint({ ...website, responseValidation: SUCCESS });
      assert.match(json.error ?? "", /only the first 10006 bytes/);
    } finally {
      close();
    }
  }
});
