import test from "node:test";
import assert from "node:assert/strict";

import { buildClientEmail, clientDuration, clientPercent, type ClientEmailOptions, type ClientEmailPeriod } from "../sla-client-email-html";
import { sampleClientPeriod } from "../sla-client-sample";
import { SLA_EMAIL_BUDGET_BYTES, type SlaEmail } from "../sla-email-html";
import { computePeriod, type SlaCheckInput, type SlaDailyRow, type SlaSegment } from "../sla-math";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const start = Date.parse("2026-12-01T00:00:00Z");
const report = { id: "r1", name: "Acme Corp", timezone: "UTC", branding: { companyName: "Studio North" } };
const opts: ClientEmailOptions = { unsubscribeUrl: "https://u.example/?r=1&t=x", senderLabel: "Studio North" };

const site = (id: string, over: Partial<SlaCheckInput> = {}): SlaCheckInput => ({ checkId: id, name: `${id}.example.com`, url: `https://${id}.example.com`, ...over });

/** December 2026 through the real math. `measuredDays` of 31 have data. */
function month(checks: SlaCheckInput[], segments: Record<string, SlaSegment[]> = {}, over: { measuredDays?: number; through?: number } = {}): ClientEmailPeriod {
  const rows: SlaDailyRow[] = checks.flatMap((c) => Array.from({ length: over.measuredDays ?? 31 }, (_, d) => {
    const a = start + d * DAY;
    return { checkId: c.checkId, day: new Date(a).toISOString().slice(0, 10), coveredToMs: a + DAY, segments: (segments[c.checkId] ?? []).filter((s) => s.startMs >= a && s.startMs < a + DAY) };
  }));
  return computePeriod({ period: "2026-12", timezone: "UTC", targetPercent: 99.9, countBlockedAsDown: false, checks, rows, dataThroughMs: over.through ?? start + 32 * DAY });
}
const down = (fromH: number, minutes: number): SlaSegment => ({ state: "down", startMs: start + fromH * HOUR, endMs: start + fromH * HOUR + minutes * MIN });

/** What a reader sees: no tags, no style, entities left as they are. */
const visible = (e: SlaEmail) => e.html.replace(/<style>.*?<\/style>/s, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const links = (e: SlaEmail) => [...e.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);

const BANNED = /\b(checks?|probes?|coverage|error budget|budget|target|breached|met|sla|incidents?|availability)\b/i;
function assertClientLanguage(e: SlaEmail) {
  for (const s of [e.subject, visible(e), e.text]) {
    assert.doesNotMatch(s, BANNED);
    assert.doesNotMatch(s, /[\u2013\u2014]| -- |undefined|null|NaN/);
  }
  assert.deepEqual([...new Set(links(e))].sort(), ["https://exit1.dev", "https://u.example/?r=1&amp;t=x"]);
  assert.ok(!e.html.includes("app.exit1.dev") && !e.text.includes("app.exit1.dev"));
}

test("a normal month: subject, sentence, figures, table, outages, footer", () => {
  const e = buildClientEmail(report, month([site("www"), site("shop")], { shop: [down(50, 12), down(100, 3)] }), opts);
  assert.equal(e.subject, "Acme Corp: December 2026 website report, 99.98% online");
  const v = visible(e);
  assert.match(v, /Your 2 websites were online 99\.98% of the time in December 2026\. There were 2 outages, 15 minutes of downtime in total\./);
  assert.match(v, /Dec 3, 2026, 02:00/);
  assert.match(v, /Planned maintenance is not counted as downtime\./);
  assert.match(v, /Sent on behalf of Studio North via exit1\.dev/);
  assert.ok(e.html.includes("<a href=\"https://exit1.dev\""));
  assert.ok(v.indexOf("shop.example.com") < v.indexOf("www.example.com"), "the site with outages comes first");
  for (const t of ["Your 2 websites", "shop.example.com", "12 minutes", "Unsubscribe: https://u.example"]) assert.ok(e.text.includes(t), t);
  assertClientLanguage(e);
});

test("a quiet month says so, and is the only way to 100%", () => {
  const e = buildClientEmail(report, month([site("www")]), opts);
  assert.equal(e.subject, "Acme Corp: December 2026 website report, 100% online");
  assert.match(visible(e), /Your website was online 100% of the time in December 2026\. There were no outages\./);
  assert.match(visible(e), /No outages this month\./);
  assertClientLanguage(e);
});

test("user text is escaped and the note keeps its line breaks", () => {
  const evil = "<script>alert(\"x\")</script>";
  const e = buildClientEmail(
    { ...report, name: evil, branding: { companyName: evil, logoUrl: "https://a.com/x.png\"onerror=\"x", brandColor: "red;background:url(x)" } },
    month([site("www", { name: evil })], { www: [down(5, 5)] }),
    { ...opts, senderLabel: evil, note: `Hello\n${evil}\n<a href="https://evil.example">x</a>` },
  );
  assert.ok(!e.html.includes("<script>") && !e.html.includes("\"onerror=\"") && !e.html.includes("url(x)"));
  assert.ok(e.html.includes("Hello<br>&lt;script&gt;"));
  assert.ok(!links(e).includes("https://evil.example"));
  assert.ok(e.text.includes(`Hello\n${evil}`));
});

test("the note comes after the sentence and before the figures; without one there is no section", () => {
  const v = visible(buildClientEmail(report, month([site("www")]), { ...opts, note: "New menu is live." }));
  assert.ok(v.indexOf("were no outages") < v.indexOf("A note from Studio North"));
  assert.ok(v.indexOf("New menu is live.") < v.indexOf("The month in numbers"));
  assert.ok(!visible(buildClientEmail(report, month([site("www")]), { ...opts, note: "" })).includes("A note"));
});

test("extras: response times and expiry, near ones marked; unknown ones drop their column or section", () => {
  const p = month([site("www"), site("shop")]);
  const read = start + 31 * DAY + 2 * HOUR;
  const full: ClientEmailPeriod = { ...p, computedAt: read, extras: { avgResponseMs: 312, checks: {
    www: { avgResponseMs: 184, sslExpiresAt: read + 29.5 * DAY, domainExpiresAt: read + 200 * DAY },
    shop: { avgResponseMs: 1400, sslExpiresAt: read - DAY, domainExpiresAt: null },
  } } };
  const e = buildClientEmail(report, full, opts);
  const v = visible(e);
  for (const t of ["Average response time 312 ms", "1.4 seconds", "Expires in 29 days", "Expired", "Security certificates and domain names", "Domain expires", "Most certificates renew automatically. Ask Studio North if you are unsure."]) assert.ok(v.includes(t), t);
  assert.equal(v.match(/Expires in/g)?.length, 1);
  assert.ok(e.text.includes("Most certificates renew automatically."));
  assert.ok(!v.includes("Not known"));
  assertClientLanguage(e);

  const noDomain = visible(buildClientEmail(report, { ...full, extras: { avgResponseMs: null, checks: {
    www: { avgResponseMs: null, sslExpiresAt: read + 90 * DAY, domainExpiresAt: null },
    shop: { avgResponseMs: null, sslExpiresAt: null, domainExpiresAt: null },
  } } }, opts));
  assert.ok(!noDomain.includes("if you are unsure"));
  assert.ok(!/response time/i.test(noDomain) && !noDomain.includes("Domain expires") && noDomain.includes("Certificate expires"));

  const nulls = { avgResponseMs: null, sslExpiresAt: null, domainExpiresAt: null };
  const empties: Array<ClientEmailPeriod["extras"]> = [undefined, { avgResponseMs: null, checks: { www: nulls, shop: nulls } }, { avgResponseMs: null, checks: {} }];
  for (const extras of empties) {
    const none = buildClientEmail(report, { ...p, extras }, opts);
    assert.ok(!/response time|certificate|domain/i.test(visible(none) + none.text));
    assertClientLanguage(none);
  }
});

test("too little data: no online figure anywhere, and no claim that nothing happened", () => {
  const e = buildClientEmail(report, month([site("www")], {}, { measuredDays: 10 }), opts);
  assert.equal(e.subject, "Acme Corp: December 2026 website report");
  for (const s of [visible(e), e.text]) {
    assert.ok(!s.includes("100%"));
    assert.ok(!/were no outages|No outages this month/.test(s));
    assert.match(s, /less than half of the time/);
  }
  assert.match(visible(e), /no measurements for about 68% of the time/);
  assertClientLanguage(e);
});

test("no data at all, and one silent site among good ones", () => {
  const none = buildClientEmail(report, month([site("www")], {}, { measuredDays: 0 }), opts);
  assert.match(visible(none), /We have no measurements for December 2026\./);
  assert.ok(!visible(none).includes("100%") && !/no outages/i.test(visible(none)));
  assertClientLanguage(none);

  const p = month([site("a"), site("b"), site("c")]);
  const good = month([site("a"), site("b")]);
  const silent = month([site("c")], {}, { measuredDays: 0 });
  const mixed = { ...p, checks: [...good.checks, ...silent.checks], overall: { ...p.overall, noDataMs: silent.overall.noDataMs, upMs: good.overall.upMs, coverage: 2 / 3 } };
  const v = visible(buildClientEmail(report, mixed, opts));
  assert.match(v, /100% of the time we measured in December 2026\. We saw no outages in the time we measured\./);
  assert.match(v, /c\.example\.com No data Downtime and outages unknown/);
  assert.match(v, /no measurements for about 33% of the time/);
});

test("a deleted check that was not measured this month is left out of everything", () => {
  const gone = (id: string): SlaCheckInput => ({ checkId: id, name: "Deleted check", url: "", deleted: true });
  const live = [site("www")];
  const all = month([...live, gone("x"), gone("y")]);
  const empty = month([gone("x"), gone("y")], {}, { measuredDays: 0 });
  const good = month(live);
  const p = { ...all, checks: [...good.checks, ...empty.checks], overall: { ...good.overall, noDataMs: empty.overall.noDataMs, coverage: 1 / 3, insufficientData: true } };
  const e = buildClientEmail(report, p, opts);
  const plain = buildClientEmail(report, good, opts);
  assert.deepEqual([e.subject, e.html, e.text, e.shown], [plain.subject, plain.html, plain.text, plain.shown]);
  // Removed during the month: it was measured, so it stays.
  assert.match(visible(buildClientEmail(report, all, opts)), /Your 3 websites were.*Removed website/);
  assertClientLanguage(buildClientEmail(report, empty, opts));
});

test("monitoring that began during the month gets no full month claim", () => {
  const dec12 = { createdAtMs: start + 11 * DAY + 9 * HOUR };
  const one = buildClientEmail(report, month([site("www", dec12)]), opts);
  assert.equal(one.subject, "Acme Corp: December 2026 website report, 100% online since Dec 12, 2026");
  assert.match(visible(one), /Your website was online 100% of the time since we started measuring it on Dec 12, 2026\. We saw no outages in the time we measured\./);
  assert.ok(!visible(one).includes("No outages this month"));
  assertClientLanguage(one);

  const many = Array.from({ length: 50 }, (_, i) => site(`s${i}`, i === 7 ? dec12 : {}));
  const e = buildClientEmail(report, month(many), opts);
  assert.match(visible(e), /Your 50 websites were online 100% of the time we measured in December 2026\./);
  assert.match(visible(e), /s7\.example\.com 100% online No downtime Measured since Dec 12, 2026/);
  assert.equal(visible(e).match(/Measured since/g)?.length, 1);
  assert.match(e.text, /s7\.example\.com \(measured since Dec 12, 2026\)/);
  assert.ok(!e.subject.includes("since"));

  // Created earlier, or during the first day: an ordinary month.
  for (const createdAtMs of [start - DAY, start + 9 * HOUR]) {
    assert.ok(!visible(buildClientEmail(report, month([site("www", { createdAtMs })]), opts)).includes("since"));
  }
});

test("a small gap is not mentioned", () => {
  const gap: SlaSegment = { state: "no_data", startMs: start + 5 * HOUR, endMs: start + 8 * HOUR };
  assert.ok(!visible(buildClientEmail(report, month([site("www")], { www: [gap] }), opts)).includes("no measurements"));
});

test("anything that is not a web address makes it monitors; a deleted one is not called a check", () => {
  const e = buildClientEmail(report, month([site("www"), { checkId: "db", name: "Database", url: "db.example.com:5432" }, { checkId: "x", name: "Deleted check", url: "", deleted: true }]), opts);
  assert.match(visible(e), /Your 3 monitors were online/);
  assert.match(visible(e), /Removed monitor/);
  assertClientLanguage(e);
});

test("an open month is a preview, a test send says so", () => {
  const e = buildClientEmail(report, month([site("www")], { www: [down(230, 30)] }, { measuredDays: 10, through: start + 10 * DAY - 6 * HOUR }), { ...opts, test: true });
  assert.match(e.subject, /^\[Test\] Acme Corp: December 2026 website report, \d\d\.\d\d% online so far$/);
  assert.match(visible(e), /Test email\. Only you received it\. Preview, month in progress\./);
});

test("the size budget holds for 250 sites with long names, and the footer survives", () => {
  const checks = Array.from({ length: 250 }, (_, i) => site(`s${i}`, { name: `${"n".repeat(120)}${i}` }));
  const p = month(checks, Object.fromEntries(checks.slice(0, 200).map((c, i) => [c.checkId, [down(i, 1 + i)]])));
  p.extras = { avgResponseMs: 100, checks: Object.fromEntries(checks.map((c, i) => [c.checkId, { avgResponseMs: 100 + i, sslExpiresAt: start + (40 + i) * DAY, domainExpiresAt: start + 300 * DAY }])) };
  const e = buildClientEmail(report, p, { ...opts, note: "y\n".repeat(499) });
  assert.ok(Buffer.byteLength(e.html) <= SLA_EMAIL_BUDGET_BYTES);
  assert.ok(e.shown.checks >= 10 && e.shown.checks < 250);
  assert.ok(e.html.includes("Unsubscribe from this report"));
  assert.match(visible(e), /And \d+ more websites not listed here\./);
  assert.match(visible(e), /shorter outages not listed here\./);
  assertClientLanguage(e);
});

test("narrow by nature: no fixed page width, at most two columns, and long names may break", () => {
  const name = "x".repeat(60);
  const p = month([site("www", { name }), site("shop")], { www: [down(5, 83)] });
  p.extras = { avgResponseMs: 100, checks: { www: { avgResponseMs: 100, sslExpiresAt: start + 40 * DAY, domainExpiresAt: start + 300 * DAY } } };
  const html = buildClientEmail({ ...report, name }, p, { ...opts, senderLabel: name, note: name, test: true }).html
    // Outlook alone reads this part, and needs its fixed width.
    .replace(/<!--\[if mso\]>.*?<!\[endif\]-->/gs, "").replace(/<style>.*?<\/style>/s, "");
  for (const w of html.matchAll(/(?<!max-)width(?:="|:)(\d+)(?!\d*%)/g)) assert.ok(Number(w[1]) <= 160, w[0]);
  for (const row of html.matchAll(/<tr>((?:(?!<table|<tr>).)*?)<\/tr>/gs)) assert.ok((row[1].match(/<t[dh]\b/g) ?? []).length <= 2);
  assert.match(html, /max-width:600px;table-layout:fixed;word-break:break-word/);
});

test("50 ordinary sites fit without cutting rows", () => {
  const checks = Array.from({ length: 50 }, (_, i) => site(`site-number-${i}`));
  const p = month(checks, { "site-number-3": [down(5, 5)] });
  p.extras = { avgResponseMs: 100, checks: Object.fromEntries(checks.map((c, i) => [c.checkId, { avgResponseMs: 100 + i, sslExpiresAt: start + (40 + i) * DAY, domainExpiresAt: start + 300 * DAY }])) };
  assert.equal(buildClientEmail(report, p, opts).shown.checks, 50);
});

test("email-safe markup", () => {
  const { html } = buildClientEmail(report, sampleClientPeriod(), { ...opts, note: "Hi" });
  assert.ok(!/display:\s*(flex|grid)/.test(html) && !html.includes("var("));
  for (const t of html.match(/<table\b[^>]*>/g) ?? []) {
    assert.match(t, /role="presentation"/);
    assert.match(t, /width="/);
  }
});

test("the example is labelled as such and follows the same rules", () => {
  const e = buildClientEmail(report, sampleClientPeriod(), { ...opts, sample: true });
  assert.match(visible(e), /Example data\./);
  assert.match(e.text, /Example data\./);
  assert.match(visible(e), /\(45 minutes this month\)/);
  assertClientLanguage(e);
});

test("numbers in words", () => {
  assert.equal(clientPercent(1), "100%");
  assert.equal(clientPercent(0.999999), "99.99%");
  assert.equal(clientPercent(0.9998), "99.98%");
  assert.equal(clientDuration(400), "1 second");
  assert.equal(clientDuration(59.7 * 1000), "1 minute");
  assert.equal(clientDuration(83 * MIN), "1 hour 23 minutes");
  assert.equal(clientDuration(59.8 * MIN), "1 hour");
  assert.equal(clientDuration(51 * HOUR), "2 days 3 hours");
});

test("the online figure never rounds up to 100, in the HTML, the text and the subject", () => {
  // 1 ms down in a month of 250 checks.
  assert.equal(clientPercent(1 - 1.5e-12), "99.99%");
  assert.equal(clientPercent(0.9995), "99.95%");
  const period = sampleClientPeriod();
  const e = buildClientEmail(
    { id: "r1", name: "Shop", timezone: "UTC" },
    { ...period, overall: { ...period.overall, availability: 0.9999896 } },
    { unsubscribeUrl: "https://u.example", senderLabel: "Acme" },
  );
  for (const part of [e.subject, e.html, e.text]) assert.ok(part.includes("99.99%") && !part.includes("99.999%"));
  assert.ok(e.text.includes("Online: 99.99%"));
});
