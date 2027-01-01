import test from "node:test";
import assert from "node:assert/strict";
import http from "http";
import zlib from "zlib";

import { checkRestEndpoint, performHttpRequest } from "../check-utils";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import { VALIDATION_BODY_BYTES, bodyReadLimit, earlyOutcomeTest } from "../response-validation";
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

test("a body of exactly the cap is read whole", async () => {
  const { port, close } = await serveBody(jsonOfBytes(VALIDATION_BODY_BYTES));
  try {
    assert.equal((await checkRestEndpoint(makeWebsite(port, SUCCESS))).status, "online");
  } finally {
    close();
  }
});

test("JSON over the cap is not checked: online with a note, and only 8 KB kept", async () => {
  for (const filler of ["x", "\u5168"]) {
    const { port, close } = await serveBody(jsonOfBytes(VALIDATION_BODY_BYTES + 1, filler));
    try {
      const result = await checkRestEndpoint(makeWebsite(port, SUCCESS));
      assert.deepEqual([result.status, result.detailedStatus], ["online", "UP"]);
      assert.match(result.error ?? "", /JSON rule could not be checked: the response is longer than 1 MB/);
      assert.ok((result.error ?? "").length < 250);
      assert.equal(result.responseBodySample, undefined);
      // A character cut in half becomes one replacement character of 3 bytes.
      const kept = Buffer.byteLength(result.responseBody ?? "");
      assert.ok(kept > 8000 && kept <= 8194);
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
    assert.deepEqual(plain.bodyCut, { bytes: 8192, why: "limit" });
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

test("a response that breaks off after 8 KB is judged on what came in, and is down without the text", async () => {
  const { port, close } = await startServer((req, res) => {
    res.write(`needle${"x".repeat(10_000)}`);
    setTimeout(() => res.socket?.resetAndDestroy(), 50);
  });
  try {
    const website = makeWebsite(port, { containsText: ["needle"] });
    const result = await checkRestEndpoint(website);
    assert.equal(result.status, "online", result.error);
    assert.ok(result.responseTime < 500, `response time ${result.responseTime} counts the rest of the body`);
    for (const rule of [SUCCESS, { containsText: ["absent"] }]) {
      const down = await checkRestEndpoint({ ...website, responseValidation: rule });
      assert.equal(down.status, "offline");
      // JSON that can not be JSON is called that, whatever broke.
      assert.match(down.error ?? "", rule === SUCCESS ? /not valid JSON/ : /only the first 10006 bytes arrived before/);
    }
  } finally {
    close();
  }
});

const serveWith = (encoding: string, body: Buffer) => startServer((req, res) => {
  res.setHeader("content-encoding", encoding);
  res.end(body);
});

const KB = 1024;
const PHRASE = "K\u00f8b billetter \u5168";
const pageWith = (phraseAtKb: number, totalKb: number): string =>
  `${"x".repeat(phraseAtKb * KB)}${PHRASE}${"y".repeat((totalKb - phraseAtKb) * KB)}`;

test("text 200 KB into a 500 KB page is found", async () => {
  const { port, close } = await serveBody(pageWith(200, 500));
  try {
    const result = await checkRestEndpoint(makeWebsite(port, { containsText: [PHRASE.toUpperCase()] }));
    assert.equal(result.status, "online", result.error);
    assert.ok((result.responseBody ?? "").length <= 8192);
  } finally {
    close();
  }
});

test("a phrase split over chunks is found, also in the middle of a character", async () => {
  const page = Buffer.from(pageWith(200, 210));
  const start = page.indexOf(Buffer.from(PHRASE));
  for (const cut of [start + 2, start + 4, page.indexOf(Buffer.from("\u5168")) + 1]) {
    const { port, close } = await startServer((req, res) => {
      res.write(page.subarray(0, cut));
      setTimeout(() => res.end(page.subarray(cut)), 30);
    });
    try {
      const result = await checkRestEndpoint(makeWebsite(port, { containsText: [PHRASE] }));
      assert.equal(result.status, "online", result.error);
    } finally {
      close();
    }
  }
});

test("the read stops once the text is found, and goes on for forbidden text and JSON", async () => {
  const { port, close } = await serveBody(pageWith(1, 900));
  const read = async (rule: NonNullable<Website["responseValidation"]>) => {
    return performHttpRequest({
      url: `http://127.0.0.1:${port}`, method: "GET", headers: {}, useRange: false, readBody: true, totalTimeoutMs: 5000,
      maxBodyBytes: bodyReadLimit(rule), isBodySettled: earlyOutcomeTest(rule),
    });
  };
  try {
    const found = await read({ containsText: [PHRASE] });
    assert.ok((found.body?.length ?? 0) < 200 * KB, `read ${found.body?.length}`);
    for (const rule of [{ containsText: [PHRASE], notContainsText: ["nope"] }, { containsText: [PHRASE], jsonPath: "$.a" }]) {
      const whole = await read(rule);
      assert.ok((whole.body?.length ?? 0) > 900 * KB);
      assert.equal(whole.bodyCut, undefined);
    }
  } finally {
    close();
  }
});

test("a compressed body is judged on its text", async () => {
  const page = pageWith(200, 500);
  const json = jsonOfBytes(300 * KB);
  const encodings: Array<[string, (b: string) => Buffer]> = [
    ["gzip", zlib.gzipSync], ["br", zlib.brotliCompressSync], ["deflate", zlib.deflateSync],
  ];
  for (const [encoding, compress] of encodings) {
    const { port, close } = await startServer((req, res) => {
      res.setHeader("content-encoding", encoding);
      res.end(compress(req.url === "/json" ? json : page));
    });
    try {
      const site = makeWebsite(port, { containsText: [PHRASE] });
      const hit = await checkRestEndpoint(site);
      assert.equal(hit.status, "online", `${encoding}: ${hit.error}`);
      const miss = await checkRestEndpoint({ ...site, responseValidation: { containsText: ["absent"] } });
      assert.equal(miss.status, "offline");
      assert.doesNotMatch(miss.error ?? "", /only the first/);
      assert.equal(miss.responseBodySample, "x".repeat(8192));
      const asJson = await checkRestEndpoint({ ...site, url: `${site.url}/json`, responseValidation: SUCCESS });
      assert.equal(asJson.status, "online", `${encoding}: ${asJson.error}`);
    } finally {
      close();
    }
  }
});

test("a wrong Content-Encoding is judged on the bytes as sent", async () => {
  const { port, close } = await startServer((req, res) => {
    res.setHeader("content-encoding", "gzip");
    res.write("x".repeat(20 * KB));
    setTimeout(() => res.end("plain footer"), 30);
  });
  try {
    const result = await checkRestEndpoint(makeWebsite(port, { containsText: ["plain footer"] }));
    assert.equal(result.status, "online", result.error);
  } finally {
    close();
  }
});

test("compressed data that breaks off is judged on what came in, not as a whole page", async () => {
  // Random text, so the compressed form is long enough to cut.
  const text = Array.from({ length: 40_000 }, () => Math.random().toString(36).slice(2, 6)).join("");
  const packed = zlib.gzipSync(text);
  const { port, close } = await serveWith("gzip", packed.subarray(0, packed.length / 2));
  try {
    const result = await checkRestEndpoint(makeWebsite(port, { containsText: ["absent!"] }));
    assert.equal(result.status, "offline");
    assert.match(result.error ?? "", /only the first \d+ bytes arrived/);
  } finally {
    close();
  }
});

test("bytes after the end of the compressed data do not keep the connection open", async () => {
  const packed: Array<[string, Buffer]> = [
    ["gzip", zlib.gzipSync(pageWith(20, 30))],
    ["br", zlib.brotliCompressSync(pageWith(20, 30))],
    ["deflate", zlib.deflateSync(pageWith(20, 30))],
  ];
  for (const [encoding, body] of packed) {
    for (const trickles of [true, false]) {
      let closed: () => void = () => undefined;
      const connectionClosed = new Promise<void>((resolve) => { closed = resolve; });
      const { port, close } = await startServer((req, res) => {
        res.setHeader("content-encoding", encoding);
        res.write(Buffer.concat([body, Buffer.alloc(64)]));
        const drip = trickles ? setInterval(() => res.write(Buffer.alloc(8)), 20) : undefined;
        res.on("close", () => { clearInterval(drip); closed(); });
      });
      try {
        // The text is missing, so nothing but the end of the data stops the read.
        const result = await checkRestEndpoint(makeWebsite(port, { containsText: ["absent"] }));
        assert.equal(result.status, "offline", `${encoding}: ${result.error}`);
        assert.doesNotMatch(result.error ?? "", /only the first/);
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${encoding}, trickles ${trickles}: connection left open`)), 1000);
        });
        await Promise.race([connectionClosed, late]);
        clearTimeout(timer);
      } finally {
        close();
      }
    }
  }
});

test("compressed bytes that give no text before our time is up: rule not checked, never skipped", async () => {
  // A gzip header with a file name that never ends: bytes come in, nothing comes out.
  const header = Buffer.from([0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 3]);
  const { port, close } = await startServer((req, res) => {
    res.setHeader("content-encoding", "gzip");
    res.write(Buffer.concat([header, Buffer.alloc(9000, "n")]));
    const drip = setInterval(() => res.write("n"), 50);
    res.on("close", () => clearInterval(drip));
  });
  try {
    // 1.05 s in total for this interval.
    for (const rule of [{ containsText: ["needle"] }, SUCCESS]) {
      const result = await checkRestEndpoint({ ...makeWebsite(port, rule), checkFrequency: 0.025 });
      assert.equal(result.status, "online");
      assert.match(result.error ?? "", /rule could not be checked: .*our time for reading it was up/);
      assert.ok(result.responseTime < 500);
    }
  } finally {
    close();
  }
});

test("a compression bomb stops at the cap, counted after decompression", async () => {
  const bomb = zlib.gzipSync(Buffer.alloc(200 * KB * KB, "x"));
  assert.ok(bomb.length < 300 * KB);
  const { port, close } = await serveWith("gzip", bomb);
  try {
    const before = process.memoryUsage().arrayBuffers;
    const result = await checkRestEndpoint(makeWebsite(port, { containsText: ["absent"] }));
    assert.equal(result.status, "online");
    assert.match(result.error ?? "", /not in the first 1 MB/);
    assert.ok(process.memoryUsage().arrayBuffers - before < 20 * KB * KB);
  } finally {
    close();
  }
});

test("text past the cap: online, and the note says how much was read", async () => {
  const { port, close } = await serveBody(pageWith(1100, 1200));
  try {
    const site = makeWebsite(port, { containsText: [PHRASE] });
    const result = await checkRestEndpoint(site);
    assert.deepEqual([result.status, result.detailedStatus, result.responseBodySample], ["online", "UP", undefined]);
    assert.match(result.error ?? "", /text rule could not be checked: .* is not in the first 1 MB of the response/);
    // Forbidden text in the part we read is certain.
    const bad = await checkRestEndpoint({ ...site, responseValidation: { containsText: [PHRASE], notContainsText: ["xxx"] } });
    assert.equal(bad.status, "offline");
    assert.match(bad.error ?? "", /forbidden text/);
  } finally {
    close();
  }
});

test("a wrong status code counts whatever the text rule says, and carries no note", async () => {
  const { port, close } = await serveBody(pageWith(1100, 1200), 500);
  try {
    const result = await checkRestEndpoint(makeWebsite(port, { containsText: [PHRASE] }));
    assert.equal(result.status, "offline");
    assert.match(result.error ?? "", /^HTTP 500/);
  } finally {
    close();
  }
});

test("when the 5 seconds are up: bytes still coming is not down, silence is down", async () => {
  await Promise.all([true, false].map(async (drips) => {
    const { port, close } = await startServer((req, res) => {
      res.write("x".repeat(70_000));
      const drip = drips ? setInterval(() => res.write("x"), 100) : undefined;
      res.on("close", () => clearInterval(drip));
    });
    try {
      const started = Date.now();
      const result = await checkRestEndpoint(makeWebsite(port, { containsText: ["needle"] }));
      const took = Date.now() - started;
      assert.equal(result.status, drips ? "online" : "offline");
      assert.match(result.error ?? "", drips
        ? /could not be checked: "needle" is not in the part of the response that came in before our time/
        : /only the first 70000 bytes arrived before the response stalled/);
      assert.ok(took > 4500 && took < 8000, `took ${took} ms`);
      assert.ok(result.responseTime < 1000);
    } finally {
      close();
    }
  }));
});

test("a stall is not slow when little of the total time is left", async () => {
  const { port, close } = await startServer((req, res) => {
    res.writeHead(200);
    res.flushHeaders();
    setTimeout(() => res.write("x".repeat(20 * KB)), 700);
  });
  try {
    // 1.05 s in total: the 8 KB are in with about 0.3 s left, then silence.
    const site = { ...makeWebsite(port, { containsText: ["absent"] }), checkFrequency: 0.025 };
    const result = await checkRestEndpoint(site);
    assert.equal(result.status, "offline");
    assert.match(result.error ?? "", /stalled or broke off/);
    assert.equal(result.ruleCheck, "failed");
  } finally {
    close();
  }
});

test("a body slower than the check timeout is not down and does not raise response time", async () => {
  const { port, close } = await startServer((req, res) => {
    res.write(`needle${"x".repeat(70 * KB)}`);
    const drip = setInterval(() => res.write("x".repeat(KB)), 20);
    res.on("close", () => clearInterval(drip));
  });
  try {
    // 1.05 s in total for this interval.
    const site = { ...makeWebsite(port, { containsText: ["absent"] }), checkFrequency: 0.025 };
    const started = Date.now();
    const miss = await checkRestEndpoint(site);
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual([miss.status, miss.statusCode], ["online", 200]);
    assert.match(miss.error ?? "", /our time for reading it was up/);
    assert.ok(miss.responseTime < 500, `response time ${miss.responseTime}`);
    assert.ok((miss.timings?.ttfbMs ?? 0) < 500);
    const hit = await checkRestEndpoint({ ...site, responseValidation: { containsText: ["needle"], notContainsText: ["absent"] } });
    assert.equal(hit.status, "online", hit.error);
  } finally {
    close();
  }
});

test("JSONPath works on an 800 KB document", async () => {
  const { port, close } = await serveBody(jsonOfBytes(800 * KB));
  try {
    const result = await checkRestEndpoint(makeWebsite(port, SUCCESS));
    assert.equal(result.status, "online", result.error);
  } finally {
    close();
  }
});

test("a check without a rule still asks for one byte and reads no body", async () => {
  let range: string | undefined;
  const { port, close } = await startServer((req, res) => {
    range = req.headers.range;
    res.setHeader("content-encoding", "gzip");
    res.end(zlib.gzipSync(pageWith(200, 500)));
  });
  try {
    const result = await checkRestEndpoint(makeWebsite(port, undefined));
    assert.equal(result.status, "online");
    assert.equal(range, "bytes=0-0");
    assert.equal(result.responseBody, undefined);
  } finally {
    close();
  }
});
