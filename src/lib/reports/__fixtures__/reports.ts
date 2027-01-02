// Made up accounts for tests and local preview. Never import this from page code.
//
// The lists are those of docs/design/reports-prototype.html. The model is the real
// one; what it must say is written out in the tests.

import type { AccountReport, CauseCode, OutageFacts, ReportCheckData, ReportSpan, SpanState } from "../../../api/account-report";
import type { Website } from "../../../types";
import type { ReportModel, Scope } from "../model-types";
import { dayKeyAt, formatTime } from "../format.ts";
import { buildReportModel } from "../model.ts";

const MIN = 60_000;
const DAY = 86_400_000;
const USER_ID = "user_fixture";

/** The last rollup, and the moment the page is looked at. */
export const FIXTURE_DATA_THROUGH_MS = Date.UTC(2026, 11, 31, 14, 10);
export const FIXTURE_NOW_MS = Date.UTC(2026, 11, 31, 14, 25);

export interface ReportFixture {
  report: AccountReport;
  checks: Website[];
  model: ReportModel;
  nowMs: number;
}

export interface FixtureOptions {
  days?: 7 | 30 | 90;
  /** Fill the R2 fields: causes, alarms held back and speed. */
  r2?: boolean;
  scope?: Scope;
  timeZone?: string;
}

interface Monitor {
  id: string; name: string; host: string; folder?: string; type?: Website["type"]; ip?: string; org?: string; home?: "eu" | "us";
  /** Typical ms, slow as a multiple of it, first byte share. */
  typical: number; slow: number; firstByte: number;
  /** From this day on the typical time is another one. */
  shift?: [day: string, ms: number];
  cert?: string; domain?: string; created?: string; paused?: boolean;
}
type Cause = "timeout" | "http500" | "http502" | "refused" | "dns" | "cert";
interface Account {
  planDays: number; intervalMin: number; monitors: Monitor[];
  outages: [id: string, at: string, minutes: number, cause: Cause][];
  held: [id: string, at: string][];
  spans: [id: string, state: Exclude<SpanState, "d">, from: string, to: string][];
}

/** "12-17 14:02" is in 2026, "2027-01-09" is a whole date. All UTC. */
function at(text: string): number {
  const [date, time = "00:00"] = text.split(" ");
  return Date.parse(`${date.length === 5 ? `2026-${date}` : date}T${time}:00Z`);
}

/** Seeded, so every run gives the same account. */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- accounts

const ONE: Account = {
  planDays: 60, intervalMin: 5,
  monitors: [{ id: "bakery", name: "Northside Bakery", host: "northsidebakery.example", typical: 430, slow: 1.7, firstByte: 0.64, cert: "2027-02-12" }],
  outages: [["bakery", "11-18 06:40", 15, "timeout"]],
  held: [["bakery", "12-09 03:10"], ["bakery", "11-23 19:45"]],
  spans: [],
};

const SIX: Account = {
  planDays: 365, intervalMin: 1,
  monitors: [
    { id: "web", name: "Website", folder: "Production", host: "fernway.example", ip: "203.0.113.24", org: "Example Hosting", typical: 310, slow: 1.6, firstByte: 0.58, domain: "2027-02-26" },
    { id: "shop", name: "Shop", folder: "Production", host: "shop.fernway.example", ip: "203.0.113.24", org: "Example Hosting", typical: 480, slow: 1.8, firstByte: 0.69 },
    { id: "api", name: "API", folder: "Production", type: "rest_endpoint", host: "api.fernway.example", ip: "203.0.113.24", org: "Example Hosting", home: "us", typical: 190, slow: 1.7, firstByte: 0.66 },
    { id: "portal", name: "Customer portal", folder: "Internal", host: "portal.fernway.example", ip: "198.51.100.80", org: "Sample Cloud", typical: 420, slow: 1.7, firstByte: 0.74, shift: ["12-14", 760], cert: "2027-01-09" },
    { id: "docs", name: "Docs", folder: "Internal", host: "docs.fernway.example", ip: "198.51.100.12", org: "Sample Cloud", typical: 120, slow: 1.5, firstByte: 0.41, cert: "2027-02-14" },
    { id: "mail", name: "Mail server", folder: "Internal", type: "tcp", host: "mail.fernway.example:993", ip: "192.0.2.9", org: "Example Mail", typical: 38, slow: 1.4, firstByte: 0 },
  ],
  outages: [
    ["shop", "12-17 14:02", 42, "timeout"], ["web", "12-17 14:03", 40, "timeout"], ["api", "12-17 14:02", 38, "timeout"], ["shop", "12-08 09:31", 6, "http502"],
    ["shop", "11-12 02:10", 75, "http500"], ["api", "11-20 16:20", 12, "timeout"], ["web", "10-09 11:15", 9, "refused"], ["docs", "10-22 08:05", 22, "http502"],
    ["shop", "08-14 19:40", 130, "http500"], ["portal", "09-03 10:12", 18, "timeout"], ["api", "07-21 04:00", 25, "refused"],
  ],
  held: [
    ["shop", "12-05 22:14"], ["web", "12-11 07:52"], ["portal", "12-19 13:31"], ["api", "12-27 04:06"], ["docs", "11-15 10:20"],
    ["web", "11-28 23:41"], ["api", "10-06 15:09"], ["shop", "10-19 01:33"], ["docs", "10-30 12:12"], ["web", "09-11 12:12"],
  ],
  spans: [["docs", "m", "12-20 22:00", "12-20 22:45"], ["mail", "n", "12-05", "12-07"]],
};

const FIFTY_NAMES: Record<string, string[]> = {
  Clinics: ["Lakeside Dental", "Northgate Vets", "Hilltop Hospice", "Willow Physio", "Cedar Eye Care", "Meadow Family Clinic", "Parkside Hearing", "Stonebridge Dental", "Elm Street Pharmacy"],
  Restaurants: ["Olive & Thyme", "Harbour Grill", "Pine Street Cafe", "Fjord Kitchens", "Saffron House", "The Copper Pot", "Little Lantern", "Bluebird Diner", "Salt & Ember", "Juniper Yard", "Corner Noodle Bar"],
  Retail: ["Ridge Outdoor", "Copper Lane Jewelry", "Paper Crane Books", "Velvet Fox", "Tidewater Surf", "Oak & Iron", "Maison Petite", "Bright Thread", "Wren Ceramics", "Foundry Bikes", "Moss & Fern", "Kite & Key Toys"],
  Trades: ["Maple Joinery", "Ironbridge Roofing", "Brook Plumbing", "Summit Electric", "Greenline Gardens", "Stone & Slate", "Harrow Glazing", "Beacon Locksmiths", "Redfern Painting", "Anchor Removals"],
  Charities: ["Riverbank Trust", "Open Table", "Second Shelf Library", "Hearth Shelter", "Coastwatch", "Young Strings", "Seedling Fund", "Lantern Walks"],
};

const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

function fiftyAccount(): Account {
  const r = random(77);
  const shared = { ip: "198.51.100.17", org: "Example Hosting" };
  const own: Record<string, Partial<Monitor>> = {
    "Olive & Thyme": shared, "Harbour Grill": shared, "Pine Street Cafe": shared,
    "Copper Lane Jewelry": { typical: 610, slow: 1.8, firstByte: 0.78, shift: ["12-10", 1480] },
    "Ridge Outdoor": { cert: "2027-01-06" }, "Juniper Yard": { created: "10-20" },
    "Cedar Eye Care": { cert: "2027-01-27" }, "Velvet Fox": { domain: "2027-02-03" }, "Open Table": { cert: "2027-02-09" },
    "Stone & Slate": { domain: "2027-02-17" }, "Saffron House": { cert: "2027-02-20" }, "Young Strings": { cert: "2027-02-25" },
    "Foundry Bikes": { domain: "2027-02-28" },
  };
  const monitors = Object.entries(FIFTY_NAMES).flatMap(([folder, names]) => names.map((name) => ({ folder, name })))
    .map(({ folder, name }, i): Monitor => ({
      id: slug(name), name, folder, host: `${slug(name)}.example`, ip: `192.0.2.${11 + i}`,
      org: ["Sample Cloud", "Example Hosting", "Demo Servers"][(i + 1) % 3], home: (i + 1) % 4 ? "eu" : "us",
      typical: Math.round(220 + r() * 520), slow: 1.4 + r() * 0.6, firstByte: 0.45 + r() * 0.3, ...own[name],
    }));
  const outages: [string, string, number, Cause][] = [
    ["Olive & Thyme", "12-11 02:14", 95, "timeout"], ["Harbour Grill", "12-11 02:15", 88, "timeout"], ["Pine Street Cafe", "12-11 02:14", 91, "timeout"],
    ["Fjord Kitchens", "12-19 00:00", 190, "cert"], ["Maple Joinery", "12-22 18:31", 8, "http502"], ["Hilltop Hospice", "12-22 18:33", 5, "timeout"],
    ["Lakeside Dental", "12-04 10:12", 9, "http500"], ["Lakeside Dental", "12-09 21:05", 14, "http500"], ["Lakeside Dental", "12-13 07:40", 8, "http500"],
    ["Lakeside Dental", "12-18 15:22", 17, "http500"], ["Lakeside Dental", "12-23 11:31", 12, "http500"], ["Lakeside Dental", "12-28 16:48", 14, "http500"],
    ["Lakeside Dental", "11-03 13:10", 12, "http500"], ["Lakeside Dental", "11-19 08:26", 16, "http500"], ["Lakeside Dental", "10-15 20:02", 10, "http500"],
    ["Harbour Grill", "11-15 23:20", 30, "timeout"], ["Brook Plumbing", "11-08 12:05", 52, "http500"], ["Coastwatch", "11-21 03:30", 140, "refused"],
    ["Wren Ceramics", "11-26 17:45", 6, "http502"], ["Paper Crane Books", "10-11 09:00", 34, "http500"], ["Little Lantern", "10-24 14:22", 11, "timeout"],
    ["Seedling Fund", "10-29 05:10", 64, "dns"], ["Velvet Fox", "07-28 10:00", 44, "http500"], ["Open Table", "08-09 22:12", 210, "timeout"],
    ["Foundry Bikes", "08-30 06:45", 19, "http502"], ["Lakeside Dental", "09-12 13:00", 27, "http500"], ["Summit Electric", "09-20 01:15", 76, "refused"],
  ];
  const h = random(9);
  const held = [3, 5, 6, 9, 10, 13, 15, 18, 21, 24, 29, 33, 38, 41, 47, 52, 58, 66, 71, 84, 97, 110, 133, 150].map((back): [string, string] => {
    const id = monitors[Math.floor(h() * 50)].id;
    const time = new Date(at("2027-01-01") - back * DAY + Math.floor(h() * 1439) * MIN).toISOString();
    return [id, `${time.slice(0, 10)} ${time.slice(11, 16)}`];
  });
  return {
    planDays: 1095, intervalMin: 1, monitors, held,
    outages: outages.map(([name, ...rest]) => [slug(name), ...rest]),
    spans: [
      ["northgatevets", "b", "12-22 09:00", "2027-01-01"], ["secondshelflibrary", "m", "12-15 21:00", "12-15 22:30"],
      ["summitelectric", "n", "12-02", "12-04"], ["anchorremovals", "m", "12-29 05:00", "12-29 05:40"],
    ],
  };
}

/** Everything odd at once: down now, blocked, paused, brand new, expired. */
const ODD: Account = {
  planDays: 365, intervalMin: 1,
  monitors: [
    { id: "checkout", name: "Checkout", host: "checkout.brightwell.example", ip: "203.0.113.60", org: "Example Hosting", typical: 240, slow: 1.6, firstByte: 0.6 },
    { id: "store", name: "Storefront", host: "brightwell.example", ip: "203.0.113.61", org: "Example Hosting", typical: 350, slow: 1.6, firstByte: 0.6 },
    { id: "admin", name: "Admin", host: "admin.brightwell.example", ip: "203.0.113.61", org: "Example Hosting", typical: 410, slow: 1.7, firstByte: 0.6 },
    { id: "partner", name: "Partner API", type: "rest_endpoint", host: "partner.example", typical: 280, slow: 1.6, firstByte: 0.5 },
    { id: "backup", name: "Nightly backup", type: "heartbeat", host: "heartbeat", typical: 0, slow: 0, firstByte: 0 },
    { id: "blog", name: "Old blog", host: "blog.brightwell.example", typical: 300, slow: 1.5, firstByte: 0.5, paused: true },
    { id: "campaign", name: "Spring campaign", host: "spring.brightwell.example", typical: 210, slow: 1.5, firstByte: 0.5, created: "12-26 12:00" },
    { id: "jobs", name: "Jobs page", host: "jobs.brightwell.example", typical: 260, slow: 1.5, firstByte: 0.5, created: "12-31 09:00" },
    { id: "intranet", name: "Intranet", host: "intranet.brightwell.example", typical: 330, slow: 1.5, firstByte: 0.5, cert: "12-30" },
    { id: "brand", name: "Brand site with quite a long name that has to be cut somewhere", host: "a-rather-long-subdomain.brightwell.example", typical: 330, slow: 1.5, firstByte: 0.5, cert: "2027-01-06", domain: "2027-01-08" },
  ],
  outages: [["checkout", "12-31 13:32", 600, "http502"], ["store", "12-12 23:40", 55, "timeout"], ["admin", "12-12 23:42", 50, "timeout"]],
  held: [["store", "12-20 04:11"]],
  spans: [["partner", "b", "12-22 09:00", "2027-01-01"], ["backup", "m", "12-15 01:00", "12-15 03:00"], ["backup", "n", "12-18", "12-19 06:00"]],
};

function largeAccount(count: number): Account {
  const r = random(4711);
  const causes: Cause[] = ["timeout", "http500", "http502", "refused", "dns"];
  const a: Account = { planDays: 1095, intervalMin: 1, monitors: [], outages: [], held: [], spans: [] };
  const when = (daysBack: number): string => {
    const iso = new Date(FIXTURE_DATA_THROUGH_MS - daysBack * DAY).toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
  };
  for (let i = 1; i <= count; i++) {
    const nr = String(i).padStart(4, "0");
    const id = `site${nr}`;
    a.monitors.push({
      id, name: `Client site ${nr}`, folder: `Group ${Math.ceil(i / 50)}`, host: `${id}.example`, ip: `198.51.100.${i % 250}`,
      org: "Example Hosting", home: i % 4 ? "eu" : "us", typical: Math.round(150 + r() * 700), slow: 1.4 + r() * 0.6, firstByte: 0.4 + r() * 0.4,
      cert: i % 100 === 0 ? "2027-01-10" : undefined, domain: i % 90 === 0 ? "2027-02-10" : undefined,
    });
    if (i <= 12) a.outages.push([id, `12-11 02:1${4 + (i % 4)}`, 60 + i * 2, "timeout"]); // one big joint event
    else if (r() < 0.15) {
      const n = r() < 0.1 ? 8 : 1;
      // Whole slots of 7 days, so one monitor's outages never overlap.
      for (let k = 0; k < n; k++) a.outages.push([id, when(k * 7 + 0.5 + r() * 6), Math.round(2 + r() * 90), causes[Math.floor(r() * causes.length)]]);
    } else if (i % 150 === 0) a.spans.push([id, "b", "12-20 09:00", "2027-01-01"]);
    else if (i % 70 === 0) a.spans.push([id, "m", "12-15 21:00", "12-15 22:30"]);
    else if (i % 110 === 0) a.spans.push([id, "n", "12-05", "12-07"]);
    if (r() < 0.1) a.held.push([id, when(1 + r() * 55)]);
  }
  return a;
}

// ------------------------------------------------------------------ report

function startOfLocalDay(day: string, timeZone: string): number {
  const utc = Date.parse(`${day}T00:00:00Z`);
  let guess = utc;
  for (let i = 0; i < 2; i++) {
    const asUtc = Date.parse(`${dayKeyAt(guess, timeZone)}T${formatTime(guess, timeZone)}:00Z`);
    guess = utc - (asUtc - guess);
  }
  return guess;
}

const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const createdMs = (m: Monitor): number => at(m.created ?? "2026-02-03 09:00");

function buildReport(a: Account, history: "short" | "long", timeZone: string, r2: boolean): AccountReport {
  const wanted = history === "long" ? 181 : 62;
  const n = Math.min(wanted, a.planDays);
  const today = dayKeyAt(FIXTURE_DATA_THROUGH_MS, timeZone);
  const days = Array.from({ length: n }, (_, i) => addDays(today, i - n + 1));
  const dayStartsMs = [...days, addDays(today, 1)].map((d) => startOfLocalDay(d, timeZone));
  const base = dayStartsMs[0];
  const through = FIXTURE_DATA_THROUGH_MS - base;
  const checks: Record<string, ReportCheckData> = {};
  a.monitors.forEach((m, index) => {
    if (m.paused) return; // no rows at all
    const raw: ReportSpan[] = [
      ["n", 0, createdMs(m) - base],
      ...a.spans.filter((s) => s[0] === m.id).map(([, state, from, to]): ReportSpan => [state, at(from) - base, at(to) - base]),
      ...a.outages.filter((o) => o[0] === m.id).map(([, from, minutes]): ReportSpan => ["d", at(from) - base, at(from) - base + minutes * MIN]),
    ];
    const spans = raw.map(([state, from, to]): ReportSpan => [state, Math.max(0, from), Math.min(through, to)])
      .filter(([, from, to]) => to > from).sort((x, y) => x[1] - y[1]);
    checks[m.id] = { spans, ...(r2 ? r2Fields(a, m, index, spans, base) : {}) };
  });
  return {
    v: 1, timeZone, historyStartMs: base, dataThroughMs: FIXTURE_DATA_THROUGH_MS, days, dayStartsMs,
    planDays: a.planDays, limitedByPlan: a.planDays < wanted, checks, ...(r2 ? { factsThroughMs: FIXTURE_DATA_THROUGH_MS } : {}),
  };
}

const CAUSES: Record<Cause, { code: CauseCode; status: number | null }> = {
  timeout: { code: "timeout", status: null },
  http500: { code: "server_error", status: 500 },
  http502: { code: "gateway", status: 502 },
  refused: { code: "refused", status: null },
  dns: { code: "dns", status: null },
  cert: { code: "cert_expired", status: null },
};
const REGIONS = { eu: "vps-eu-1", us: "vps-us-1" };

function r2Fields(a: Account, m: Monitor, index: number, spans: ReportSpan[], base: number): Partial<ReportCheckData> {
  const home = m.home ?? "eu";
  const outages = a.outages.filter((o) => o[0] === m.id && spans.some((s) => s[0] === "d" && s[1] === at(o[1]) - base))
    .map(([, from, , cause], i): OutageFacts => {
      const start = at(from) - base;
      return {
        start, firstFailure: start >= a.intervalMin * MIN ? start - a.intervalMin * MIN : null,
        cause: CAUSES[cause].code, statusCode: CAUSES[cause].status, region: REGIONS[home],
        peer: i % 5 === 4 ? null : { region: REGIONS[home === "eu" ? "us" : "eu"], agreed: true, at: start - 2000 },
        alertSent: i % 5 === 3 ? null : i % 5 !== 1,
        ips: m.ip ? [m.ip] : [], org: m.org ?? null, cdn: null,
      };
    }).sort((x, y) => x.start - y.start);
  // Real data has gaps: one outage of a monitor with many has no facts.
  if (outages.length > 4) outages.splice(2, 1);
  const held = a.held.filter((h) => h[0] === m.id).map((h) => at(h[1]) - base).filter((t) => t >= 0).sort((x, y) => x - y);
  const firstUtcDay = new Date(base).toISOString().slice(0, 10);
  const firstMs = Date.parse(`${firstUtcDay}T00:00:00Z`);
  const r = random(1037 + index * 37);
  const typicalMs: (number | null)[] = [];
  const slowMs: (number | null)[] = [];
  for (let day = firstMs; day < FIXTURE_DATA_THROUGH_MS; day += DAY) {
    const gone = spans.filter((s) => s[0] === "b" || s[0] === "n").reduce((sum, s) => sum + overlap(s[1] + base, s[2] + base, day, day + DAY), 0);
    const level = m.shift && day >= at(m.shift[0]) ? m.shift[1] : m.typical;
    const typical = level * (0.94 + r() * 0.12);
    const slow = typical * m.slow * (0.95 + r() * 0.1);
    const measured = m.type !== "heartbeat" && gone <= DAY / 2;
    typicalMs.push(measured ? Math.round(typical) : null);
    slowMs.push(measured ? Math.round(slow) : null);
  }
  const share = m.firstByte || null;
  return { outages, held, ...(m.type === "heartbeat" ? {} : { speed: { firstUtcDay, typicalMs, slowMs, firstByte: { d7: share, d30: share, d90: share } } }) };
}

const overlap = (a: number, b: number, c: number, d: number): number => Math.max(0, Math.min(b, d) - Math.max(a, c));

// ------------------------------------------------------------------ checks

function buildChecks(a: Account): Website[] {
  return a.monitors.map((m, i): Website => {
    const type = m.type ?? "website";
    const running = a.outages.find((o) => o[0] === m.id && at(o[1]) + o[2] * MIN > FIXTURE_DATA_THROUGH_MS);
    const blocked = a.spans.some((s) => s[0] === m.id && s[1] === "b" && at(s[3]) > FIXTURE_DATA_THROUGH_MS);
    const secure = type === "website" || type === "rest_endpoint";
    const certTo = at(m.cert ?? "2027-03-15") + 12 * 60 * MIN;
    const created = createdMs(m);
    return {
      id: m.id, userId: USER_ID, name: m.name, url: secure ? `https://${m.host}` : m.host, type,
      status: m.paused ? "unknown" : running || blocked ? "offline" : "online",
      lastStatusChange: running ? at(running[1]) : blocked ? at("12-22 09:00") : created,
      lastError: running ? "HTTP 502" : blocked ? "Blocked by the site's firewall (403)" : null,
      lastChecked: FIXTURE_NOW_MS - MIN, checkFrequency: a.intervalMin, checkRegion: m.home === "us" ? "vps-us-1" : "vps-eu-1",
      consecutiveFailures: running || blocked ? 5 : 0, consecutiveSuccesses: running || blocked || m.paused ? 0 : 50,
      disabled: !!m.paused, folder: m.folder ?? null, orderIndex: i, createdAt: created, targetIp: m.ip, targetOrg: m.org,
      ...(secure ? { sslCertificate: { valid: certTo > FIXTURE_NOW_MS, validFrom: certTo - 90 * DAY, validTo: certTo, lastChecked: FIXTURE_NOW_MS - 3 * 60 * MIN } } : {}),
      ...(m.domain ? { domainExpiry: {
        enabled: true, domain: m.host, status: "active", expiryDate: at(m.domain) + 12 * 60 * MIN, lastCheckedAt: FIXTURE_NOW_MS - DAY,
        consecutiveErrors: 0, alertThresholds: [30, 14, 7, 1], alertsSent: [],
      } } : {}),
    };
  });
}

// ---------------------------------------------------------------- fixtures

function fixture(a: Account, { days = 30, r2 = false, scope = { kind: "all" }, timeZone = "UTC" }: FixtureOptions): ReportFixture {
  const solo = scope.kind === "check" || a.monitors.length === 1;
  const report = buildReport(a, days > 31 || (solo && a.planDays > 62) ? "long" : "short", timeZone, r2);
  const checks = buildChecks(a);
  return { report, checks, model: buildReportModel({ report, checks, period: { days }, scope, nowMs: FIXTURE_NOW_MS }), nowMs: FIXTURE_NOW_MS };
}

const FIFTY = fiftyAccount();

/** One site on Free, a clean month. */
export const oneMonitor = (o: FixtureOptions = {}): ReportFixture => fixture(ONE, o);
/** Six monitors on Nano, three went down together. `scope` check "shop" gives an event with two hidden members. */
export const sixMonitors = (o: FixtureOptions = {}): ReportFixture => fixture(SIX, o);
/** Fifty sites on Pro: joint events, one blocked, maintenance, no data, dates coming up. */
export const fiftyMonitors = (o: FixtureOptions = {}): ReportFixture => fixture(FIFTY, o);
/** Ten monitors: one down now, one paused without data, one blocked, two new, one expired. No comparison. */
export const oddMonitors = (o: FixtureOptions = {}): ReportFixture => fixture(ODD, o);
/** Made by a seeded generator, for speed and scrolling. */
export const manyMonitors = (count = 1000, o: FixtureOptions = {}): ReportFixture => fixture(largeAccount(count), o);

/** Each state without and with the R2 fields. */
export const reportFixtures = {
  one: oneMonitor(), oneR2: oneMonitor({ r2: true }),
  six: sixMonitors(), sixR2: sixMonitors({ r2: true }),
  fifty: fiftyMonitors(), fiftyR2: fiftyMonitors({ r2: true }),
  odd: oddMonitors(), oddR2: oddMonitors({ r2: true }),
} satisfies Record<string, ReportFixture>;

