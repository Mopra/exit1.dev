// Made up accounts for tests and local preview. Never import this from page code.
//
// The lists are those of docs/design/reports-prototype.html. The report and the
// model are both counted from the same list, so they always agree. The counting
// here is a stand-in for src/lib/reports/model.ts, not a source for it.

import type { AccountReport, CauseCode, OutageFacts, ReportCheckData, ReportSpan, SpanState } from "../../../api/account-report";
import type { Website } from "../../../types";
import type {
  AttentionReason, ComingUpItem, DayCell, MonitorRow, Outage, OutageEvent, Period, ReportAction, ReportModel, Scope, Streak, VerdictPart,
} from "../model-types";
import {
  dayKeyAt, formatAbout, formatCount, formatDate, formatDuration, formatNumber, formatResponseTime, formatTime, joinNames,
} from "../format.ts";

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
  /** Fill the R2 fields: causes, false alarms and speed. */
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

const CAUSES: Record<Cause, { code: CauseCode; status: number | null; words: string }> = {
  timeout: { code: "timeout", status: null, words: "No answer in time" },
  http500: { code: "server_error", status: 500, words: "Server error (500)" },
  http502: { code: "gateway", status: 502, words: "Bad gateway (502)" },
  refused: { code: "refused", status: null, words: "Connection refused" },
  dns: { code: "dns", status: null, words: "Name lookup failed" },
  cert: { code: "cert_expired", status: null, words: "Certificate expired" },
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

// ------------------------------------------------------------------- model

type Draft = Omit<ReportModel, "headline" | "sub">;
interface Words { headline: VerdictPart[]; sub: VerdictPart[] }

const total = (list: readonly { startMs: number; endMs: number }[]): number => list.reduce((sum, o) => sum + o.endMs - o.startMs, 0);
const median = (list: readonly (number | null)[]): number | null => {
  const s = list.filter((v): v is number => v !== null).sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
};

function outagesOf(report: AccountReport, checkId: string): Outage[] {
  const data = report.checks[checkId];
  return (data?.spans ?? []).filter((s) => s[0] === "d").map(([, from, to]): Outage => {
    const startMs = report.historyStartMs + from;
    const endMs = report.historyStartMs + to;
    const facts = data.outages?.find((f) => f.start === from);
    return { id: `${checkId}:${startMs}`, checkId, startMs, endMs, ongoing: endMs === report.dataThroughMs, ...(facts ? { facts } : {}) };
  });
}

function cellsOf(report: AccountReport, check: Website): DayCell[] {
  const data = report.checks[check.id];
  return report.days.map((day, index): DayCell => {
    const from = Math.max(report.dayStartsMs[index], check.createdAt ?? 0);
    const to = Math.min(report.dayStartsMs[index + 1], report.dataThroughMs);
    const length = to - from;
    const partial = report.dayStartsMs[index + 1] > report.dataThroughMs;
    if (length <= 0) return { index, day, state: "o", downMs: 0, fresh: true, partial };
    const time = { d: 0, m: 0, b: 0, n: data ? 0 : length };
    for (const [state, a, b] of data?.spans ?? []) time[state] += overlap(a + report.historyStartMs, b + report.historyStartMs, from, to);
    const state = time.d > 0 ? "x" : time.b >= length / 2 ? "b" : time.n >= length / 2 ? "o" : time.m > 0 ? "m" : "c";
    return { index, day, state, downMs: time.d, fresh: false, partial };
  });
}

const flows = (c: DayCell): boolean => c.state === "c" || c.state === "m";

function longestRun(cells: DayCell[]): Streak {
  let best: Streak = { days: 0, fromIndex: cells[0].index, open: false };
  let length = 0;
  for (const c of cells) {
    length = flows(c) && !c.partial ? length + 1 : 0;
    if (length > best.days) best = { days: length, fromIndex: c.index - length + 1, open: c.index - length + 1 === 0 };
  }
  return best;
}

function runUntilNow(cells: DayCell[]): Streak {
  const last = cells[cells.length - 1];
  const none: Streak = { days: 0, fromIndex: last.index, open: false };
  if (last.partial && last.state === "x") return none;
  let i = last.partial ? cells.length - 2 : cells.length - 1;
  let length = 0;
  for (; i >= 0 && flows(cells[i]); i--) length++;
  return length ? { days: length, fromIndex: i + 1, open: i + 1 === 0 } : none;
}

function groupEvents(all: Outage[], scope: Set<string>): OutageEvent[] {
  const left = [...all].sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  const events: OutageEvent[] = [];
  while (left.length) {
    const group = [left.shift()!];
    for (let i = 0; i < left.length && left[i].startMs - group[0].startMs <= 5 * MIN;) {
      const o = left[i];
      const joins = group.every((g) => g.checkId !== o.checkId) && group.some((g) => g.endMs > o.startMs);
      if (joins) group.push(...left.splice(i, 1));
      else i++;
    }
    const outages = group.filter((o) => scope.has(o.checkId)).sort((a, b) => total([b]) - total([a]));
    if (outages.length) events.push({ id: group[0].id, startMs: Math.min(...outages.map((o) => o.startMs)), outages, hidden: group.length - outages.length, longestMs: total([outages[0]]) });
  }
  return events.sort((a, b) => total(b.outages) - total(a.outages) || b.startMs - a.startMs);
}

const utcMidnight = (ms: number, timeZone: string): number => Date.parse(`${dayKeyAt(ms, timeZone)}T00:00:00Z`);

/** Days on the reader's calendar: 0 is today, below 0 is expired. */
function comingUp(checks: Website[], timeZone: string): ComingUpItem[] {
  return checks.flatMap((c): ComingUpItem[] => {
    const item = (kind: ComingUpItem["kind"], expiresMs: number | undefined, show: number, urgent: number): ComingUpItem[] => {
      if (!expiresMs) return [];
      const left = expiresMs - FIXTURE_NOW_MS;
      const calendar = Math.round((utcMidnight(expiresMs, timeZone) - utcMidnight(FIXTURE_NOW_MS, timeZone)) / DAY);
      const days = left <= 0 ? Math.min(-1, calendar) : calendar;
      return left <= show * DAY ? [{ checkId: c.id, name: c.name, kind, expiresMs, days, urgent: left <= urgent * DAY }] : [];
    };
    return [...item("certificate", c.sslCertificate?.validTo, 30, 14), ...item("domain", c.domainExpiry?.expiryDate, 60, 14)];
  }).sort((a, b) => a.expiresMs - b.expiresMs);
}

function slowdown(m: Monitor, data: ReportCheckData | undefined, n: number): { now: number; was: number } | null {
  const values = data?.speed?.typicalMs;
  if (!values || !m.shift) return null;
  const now = median(values.slice(-7));
  const was = median(values.slice(-2 * n, -n));
  return now !== null && was !== null && now - was >= Math.max(100, was * 0.3) ? { now, was } : null;
}

const scopeTo = (id: string): ReportAction => ({ type: "scope", scope: { kind: "check", id } });

function buildModel(a: Account, report: AccountReport, checks: Website[], n: number, scope: Scope): ReportModel {
  const tz = report.timeZone;
  const r2 = report.factsThroughMs !== undefined;
  const from = report.days.length - n;
  const period: Period = { n, from, to: report.days.length, fromMs: report.dayStartsMs[from], toMs: report.dataThroughMs };
  const inScope = checks.filter((c) => scope.kind === "all" || (scope.kind === "check" ? c.id === scope.id : c.folder === scope.path));
  const ids = new Set(inScope.map((c) => c.id));
  const cut = report.dataThroughMs - report.dayStartsMs[report.days.length - 1];
  const loaded = from - n >= 0;
  const old = loaded ? inScope.filter((c) => (c.createdAt ?? 0) <= report.dayStartsMs[from - n]).length : 0;
  const previous: Period | null = loaded && old >= inScope.length * 0.9
    ? { n, from: from - n, to: from, fromMs: report.dayStartsMs[from - n], toMs: report.dayStartsMs[from - 1] + cut } : null;
  const startedIn = (o: Outage, p: Period): boolean => o.startMs >= p.fromMs && o.startMs < p.toMs;

  const events = groupEvents(checks.flatMap((c) => outagesOf(report, c.id)).filter((o) => startedIn(o, period)), ids);
  const joint = new Set(events.filter((e) => e.outages.length + e.hidden > 1).flatMap((e) => e.outages.map((o) => o.id)));
  const soon = comingUp(inScope, tz);

  const rows = inScope.map((check): MonitorRow => {
    const m = a.monitors.find((x) => x.id === check.id)!;
    const data = report.checks[check.id];
    const loadedCells = cellsOf(report, check);
    const cells = loadedCells.slice(from);
    const every = outagesOf(report, check.id);
    const outages = every.filter((o) => startedIn(o, period));
    const since = Math.max(period.fromMs, check.createdAt ?? 0);
    const gone = data ? data.spans.filter((s) => s[0] === "b" || s[0] === "n")
      .reduce((sum, s) => sum + overlap(s[1] + report.historyStartMs, s[2] + report.historyStartMs, since, period.toMs), 0) : period.toMs - since;
    const inState = (state: string): number => (data?.spans ?? []).filter((s) => s[0] === state)
      .reduce((sum, s) => sum + overlap(s[1] + report.historyStartMs, s[2] + report.historyStartMs, since, period.toMs), 0);
    const measured = period.toMs - since - gone - inState("m");
    const attention: AttentionReason[] = [];
    const blocked = data?.spans.find((s) => s[0] === "b" && s[2] + report.historyStartMs === report.dataThroughMs);
    if (check.status === "offline" && !blocked && !check.disabled) attention.push({ rank: 0, tone: "red", text: `Down now, since ${formatTime(check.lastStatusChange!, tz)}` });
    for (const s of soon.filter((x) => x.checkId === check.id && x.urgent)) {
      const what = s.kind === "certificate" ? "Certificate" : "Domain";
      const day = formatDate(s.expiresMs, tz);
      attention.push({ rank: 1, tone: "amber", text: s.expiresMs < FIXTURE_NOW_MS ? `${what} expired on ${day}` : `${what} expires in ${formatCount(s.days, "day")}, on ${day}` });
    }
    if (blocked) attention.push({ rank: 2, tone: "muted", text: `Has blocked our checks since ${formatDate(blocked[1] + report.historyStartMs, tz)}, so we cannot say if it was up` });
    const own = outages.filter((o) => !joint.has(o.id));
    const words = own.length && r2 ? CAUSES[a.outages.find((o) => o[0] === check.id && at(o[1]) === own[0].startMs)![3]].words : null;
    // One outage without facts is enough to not speak for all of them.
    const cause = words && own.some((o) => !o.facts) ? `mostly ${words.toLowerCase()}` : words;
    if (own.length >= Math.max(3, Math.ceil(n / 15))) attention.push({ rank: 3, tone: "red", text: `Went down ${own.length} times${cause ? `: ${cause.toLowerCase()}` : ""}` });
    else if (total(own) >= Math.max(60, 2 * n) * MIN) {
      const day = formatDate(own[0].startMs, tz);
      attention.push({ rank: 3, tone: "red", text: `Down ${formatAbout(total(own))} ${own.length > 1 ? `in ${own.length} outages` : `on ${day}`}${cause ? `: ${cause.toLowerCase()}` : ""}` });
    }
    if (slowdown(m, data, n)) attention.push({ rank: 4, tone: "muted", text: `Slower since about ${formatDate(at(m.shift![0]) + DAY / 2, tz)}` });
    return {
      check, cells, outages, downMs: total(outages), previousDownMs: previous && total(every.filter((o) => startedIn(o, previous))),
      status: cells.some((c) => c.state === "x") ? "down" : period.toMs - since < DAY ? "new" : gone > (period.toMs - since) * 0.1 ? "unmeasured" : "clean",
      measuredDays: cells.filter((c) => c.state !== "b" && c.state !== "o").length,
      uptime: measured > 0 ? (measured - inState("d")) / measured : null, best: longestRun(cells), current: runUntilNow(loadedCells), attention,
    };
  });
  const rank = (r: MonitorRow): number => r.attention[0]?.rank ?? (r.outages.length ? 5 : 6);
  rows.sort((x, y) => rank(x) - rank(y) || y.downMs - x.downMs || x.check.name.localeCompare(y.check.name));
  const attention = rows.filter((r) => r.attention.length).slice(0, 5);
  const middle = rows.filter((r) => !attention.includes(r) && (r.outages.length || r.attention.length));
  const quiet = rows.filter((r) => !attention.includes(r) && !middle.includes(r));
  const solo = inScope.length === 1;

  const worthKnowing: ReportModel["worthKnowing"] = [];
  if (!solo) {
    for (const s of soon.filter((x) => x.urgent)) {
      worthKnowing.push({ icon: "shield-alert", tone: "amber", action: { type: "goto", card: "soon" },
        text: s.expiresMs < FIXTURE_NOW_MS ? `${s.name}: ${s.kind} has expired` : `${s.name}: ${s.kind} expires in ${formatCount(s.days, "day")}` });
    }
    for (const r of rows.filter((x) => x.attention.some((w) => w.rank === 2))) {
      worthKnowing.push({ icon: "ban", tone: "muted", text: `${r.check.name} blocks our checks`, action: scopeTo(r.check.id) });
    }
  }
  for (const r of rows) {
    const s = slowdown(a.monitors.find((x) => x.id === r.check.id)!, report.checks[r.check.id], n);
    if (s) worthKnowing.push({ icon: "trending-up", tone: "muted", text: `${r.check.name} got slower: ${formatResponseTime(s.now)}, was ${formatResponseTime(s.was)}`, action: { type: "speed", checkId: r.check.id } });
  }
  const held = inScope.flatMap((c) => report.checks[c.id]?.held ?? []).filter((t) => t + report.historyStartMs >= period.fromMs).length;
  if (!solo && held) {
    worthKnowing.push({ icon: "shield-check", tone: "green", action: { type: "sheet", sheet: { kind: "held" } },
      text: `${formatCount(held, "false alarm")} held back. No alert was sent for ${held === 1 ? "it" : "them"}.` });
  }
  const noun = inScope.every((c) => c.type === "website") ? "site" : "monitor";
  const draft: Draft = { period, previous, solo, noun, rows, attention, middle, quiet, events, comingUp: soon, worthKnowing: worthKnowing.slice(0, 4) };
  return { ...draft, ...(solo ? soloWords(draft, report) : manyWords(draft, report)) };
}

// ------------------------------------------------------------------- words

const good = (n: number): string => (n === 7 ? "had a clean week" : n === 30 ? "had a clean month" : `had no outage in ${n} days`);

function compared(nowMs: number, wasMs: number, n: number): VerdictPart[] {
  const before = `the ${n} days before`;
  const diff = nowMs - wasMs;
  if (Math.abs(diff) < 2 * MIN) return [{ text: `about the same as in ${before}` }];
  return [{ text: `${formatDuration(Math.abs(diff))} ${diff < 0 ? "less" : "more"}`, action: { type: "sheet", sheet: { kind: "compare" } } }, { text: ` than in ${before}` }];
}

function soloWords(d: Draft, report: AccountReport): Words {
  const r = d.rows[0];
  const name = r.check.name;
  const n = d.period.n;
  if (r.outages.length) {
    return {
      headline: [
        { text: `${name} was down for ` }, { text: formatAbout(r.downMs), action: { type: "goto", card: "outages" } },
        { text: r.outages.length > 1 ? `, in ${r.outages.length} outages.` : ` on ${formatDate(r.outages[0].startMs, report.timeZone)}.` },
      ],
      sub: r.previousDownMs === null ? []
        : r.previousDownMs === 0 ? [{ text: `There was no outage in the ${n} days before.` }]
          : [{ text: "That is " }, ...compared(r.downMs, r.previousDownMs, n), { text: "." }],
    };
  }
  return {
    headline: [{ text: `${name} ` }, { text: good(n), action: { type: "sheet", sheet: { kind: "clean" } } }, { text: "." }],
    sub: r.previousDownMs === null ? []
      : r.previousDownMs === 0 ? [{ text: `Not one outage, same as the ${n} days before.` }]
        : [{ text: `Not one outage. The ${n} days before had ` }, { text: formatAbout(r.previousDownMs), action: { type: "sheet", sheet: { kind: "compare" } } }, { text: " of down time." }],
  };
}

function manyWords(d: Draft, report: AccountReport): Words {
  const n = d.period.n;
  const clean = d.rows.filter((r) => r.status === "clean").length;
  const unmeasured = d.rows.filter((r) => r.status === "unmeasured").length;
  const downMs = total(d.rows.flatMap((r) => r.outages));
  const cleanPart: VerdictPart = {
    text: clean === d.rows.length ? `All ${formatNumber(clean)} ${d.noun}s` : `${clean ? formatNumber(clean) : "None"} of ${formatNumber(d.rows.length)} ${d.noun}s`,
    action: { type: "sheet", sheet: { kind: "clean" } },
  };
  const cleanLine: VerdictPart[] = [cleanPart, { text: ` ${good(n)}.` }];
  const downNow = d.rows.filter((r) => r.attention[0]?.rank === 0);
  const down = d.rows.filter((r) => r.outages.length).sort((a, b) => b.downMs - a.downMs);
  const headline: VerdictPart[] = [];
  const sub: VerdictPart[] = [];
  if (downNow.length) {
    headline.push({ text: downNow.length === 1 ? downNow[0].check.name : `${downNow.length} of ${formatNumber(d.rows.length)} ${d.noun}s`, action: scopeTo(downNow[0].check.id) },
      { text: ` ${downNow.length === 1 ? "is" : "are"} down right now.` });
    sub.push(...cleanLine, { text: " " });
  } else {
    headline.push(...cleanLine);
    const event = d.events.find((e) => e.outages.length > 1);
    if (event && event.longestMs >= down[0].downMs * 0.6) {
      const names = event.outages.map((o) => d.rows.find((r) => r.check.id === o.checkId)!.check.name);
      headline.push({ text: ` ${joinNames(names, 3)} went down together on ${formatDate(event.startMs, report.timeZone)}, for ` },
        { text: `up to ${formatDuration(event.longestMs)}`, action: { type: "event", id: event.id } }, { text: "." });
    } else if (down.length) {
      headline.push({ text: ` ${down[0].check.name} was down ${down.length > 1 ? "longest, " : "for "}` },
        { text: formatAbout(down[0].downMs), action: scopeTo(down[0].check.id) }, { text: "." });
    }
  }
  if (downMs) {
    sub.push({ text: "All down time added up is " }, { text: formatAbout(downMs), action: { type: "sheet", sheet: { kind: "compare" } } });
    if (d.previous) sub.push({ text: ", " }, ...compared(downMs, d.rows.reduce((s, r) => s + (r.previousDownMs ?? 0), 0), n));
    sub.push({ text: "." });
  }
  const count = (k: number, words: string): void => {
    if (k) sub.push({ text: " " }, { text: formatCount(k, d.noun), action: { type: "sheet", sheet: { kind: "clean" } } }, { text: ` ${words}` });
  };
  const fresh = d.rows.filter((r) => r.status === "new").length;
  const young = d.rows.filter((r) => r.status === "clean" && r.cells[0].fresh).length;
  count(unmeasured, "could not be measured fully.");
  count(fresh, `${fresh === 1 ? "is" : "are"} less than a day old, too new to judge.`);
  count(young, young === 1 ? "was added in that time and counts from then." : "were added in that time and count from then.");
  return { headline, sub };
}

// ---------------------------------------------------------------- fixtures

function fixture(a: Account, { days = 30, r2 = false, scope = { kind: "all" }, timeZone = "UTC" }: FixtureOptions): ReportFixture {
  const solo = scope.kind === "check" || a.monitors.length === 1;
  const report = buildReport(a, days > 31 || (solo && a.planDays > 62) ? "long" : "short", timeZone, r2);
  const checks = buildChecks(a);
  return { report, checks, model: buildModel(a, report, checks, Math.min(days, report.days.length), scope), nowMs: FIXTURE_NOW_MS };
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

