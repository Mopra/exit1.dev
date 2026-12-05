// Where a signup came from.
//
// The marketing site (exit1.dev.website, src/lib/firstTouch.ts) writes two
// first-party cookies on .exit1.dev; the app writes the same cookies when a
// visitor lands here first. At signup the app reads them, classifies each touch
// into a channel and hands the result to the recordAcquisition callable, which
// stores it once on users/{uid}.acquisition.
//
//   exit1_ft  first touch: written once, never overwritten
//   exit1_lt  last touch: replaced when a later visit has a new external source
//
// Cookie value: URI-encoded JSON { s, m, c, r, l, t } = utm_source, utm_medium,
// utm_campaign, referrer host, landing path, timestamp (ms). Keep the format in
// sync with the website module.

const FIRST = 'exit1_ft';
const LAST = 'exit1_lt';
const MAX_AGE = 400 * 24 * 60 * 60; // browsers cap cookie lifetime near 400 days
const PLACEMENT_KEY = 'exit1_placement';

// The tag the website used on its own links before it switched to ?ref=.
// Never a real source: read it as a placement instead.
const INTERNAL_SOURCE = 'exit1_website';

interface RawTouch {
  s: string;
  m: string;
  c: string;
  r: string;
  l: string;
  t: number;
}

export type AcquisitionChannel =
  | 'organic_search'
  | 'ai_assistant'
  | 'social'
  | 'referral'
  | 'email'
  | 'outbound'
  | 'paid'
  | 'direct';

export interface AcquisitionTouch {
  channel: AcquisitionChannel;
  source: string | null;
  medium: string | null;
  campaign: string | null;
  landingPath: string | null;
  referrerHost: string | null;
  capturedAt: number | null;
}

export interface AcquisitionPayload {
  first: AcquisitionTouch | null;
  last: AcquisitionTouch | null;
  /** Which website CTA was clicked (cta.ts `medium`), e.g. "status_hero". */
  placement: string | null;
  /** The CTA's campaign (cta.ts `campaign`), e.g. "home_hero". */
  placementCampaign: string | null;
}

const isOwnHost = (host: string) => host === 'exit1.dev' || host.endsWith('.exit1.dev');

// Hosts a sign-in or checkout round trip comes back from. Not a source.
const ROUND_TRIP_HOSTS = /(^|\.)(accounts\.google\.com|clerk\.com|clerk\.accounts\.dev|stripe\.com)$/;

function readCookie(name: string): RawTouch | null {
  const hit = document.cookie.split('; ').find((p) => p.startsWith(`${name}=`));
  if (!hit) return null;
  try {
    const v = JSON.parse(decodeURIComponent(hit.slice(name.length + 1)));
    return v && typeof v === 'object' ? (v as RawTouch) : null;
  } catch {
    return null;
  }
}

function writeCookie(name: string, touch: RawTouch): void {
  const domain = isOwnHost(location.hostname) ? '; domain=.exit1.dev' : '';
  const secure = location.protocol === 'https:' ? '; secure' : '';
  document.cookie =
    `${name}=${encodeURIComponent(JSON.stringify(touch))}` +
    `; path=/; max-age=${MAX_AGE}; samesite=lax${domain}${secure}`;
}

function referrerHost(): string {
  try {
    if (!document.referrer) return '';
    const host = new URL(document.referrer).hostname.toLowerCase().replace(/^www\./, '');
    if (isOwnHost(host) || host === location.hostname || ROUND_TRIP_HOSTS.test(host)) return '';
    return host.slice(0, 100);
  } catch {
    return '';
  }
}

/**
 * Record this page load: the placement a website CTA passed in ?ref=, and the
 * first/last touch cookies when the visitor landed on the app directly. Call
 * once per full page load.
 */
export function captureTouch(): void {
  try {
    const host = location.hostname;
    // Customer status pages on their own domain: a cookie there is host-only
    // and can never be read at signup.
    if (!isOwnHost(host) && host !== 'localhost') return;
    // The OAuth return leg. Its referrer is the identity provider.
    if (location.pathname.startsWith('/sso-callback')) return;

    const q = new URLSearchParams(location.search);
    const get = (k: string) => (q.get(k) || '').trim().toLowerCase().slice(0, 100);
    let s = get('utm_source');
    let m = get('utm_medium');
    let c = get('utm_campaign');

    let placement = get('ref');
    let placementCampaign = get('ref_c');
    if (s === INTERNAL_SOURCE) {
      placement = placement || m;
      placementCampaign = placementCampaign || c;
      s = '';
      m = '';
      c = '';
    }
    if (placement) {
      try {
        localStorage.setItem(PLACEMENT_KEY, JSON.stringify({ p: placement, c: placementCampaign }));
      } catch {
        // Storage unavailable: the signup is still attributed, without placement.
      }
    }

    // Ad clicks carry a click id even when nobody added utm tags.
    if (!s && (q.has('gclid') || q.has('gbraid') || q.has('wbraid'))) {
      s = 'google';
      m = m || 'cpc';
    }
    const touch: RawTouch = { s, m, c, r: referrerHost(), l: location.pathname.slice(0, 200), t: Date.now() };

    if (!readCookie(FIRST)) writeCookie(FIRST, touch);

    const last = readCookie(LAST);
    const external = Boolean(touch.s || touch.r);
    const changed = !last || last.s !== touch.s || last.m !== touch.m || last.c !== touch.c || last.r !== touch.r;
    if (!last || (external && changed)) writeCookie(LAST, touch);
  } catch {
    // Cookies blocked or a malformed URL: attribution is best effort.
  }
}

// Each pattern is tested against the utm_source when there is one, else the
// referrer host, so it has to match both "chatgpt" and "chatgpt.com".
const AI = /(chatgpt|openai|perplexity|claude\.ai|anthropic|copilot|gemini\.google|bard\.google|deepseek|phind|grok|mistral)/;
const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|yandex|baidu|ecosia|startpage|kagi|qwant|search\.brave)\b/;
const SOCIAL = /(^|\.)(reddit\.com|twitter\.com|x\.com|t\.co|facebook\.com|fb\.com|linkedin\.com|lnkd\.in|youtube\.com|youtu\.be|instagram\.com|threads\.(net|com)|tiktok\.com|bsky\.app|producthunt\.com|ycombinator\.com|discord\.(com|gg)|pinterest\.com)$|^(reddit|twitter|x|facebook|linkedin|youtube|instagram|tiktok|bluesky|producthunt|product_hunt|hackernews|hacker_news|discord)$/;
// The last entry is the Gmail Android app, which reports itself as a host.
const MAIL_HOST = /(^|\.)(mail\.google\.com|outlook\.(live|office)\.com|mail\.yahoo\.com|mail\.proton\.me|mail\.zoho\.[a-z]+)$|^com\.google\.android\.gm$/;
const OUTBOUND_SOURCE = /^(nvoke|outbound|cold_?email|tryexit1(\.com)?)$/;

/** Sort a touch into one channel. Order matters: the specific rules come first. */
export function classifyChannel(source: string, medium: string, referrer: string): AcquisitionChannel {
  const s = source.toLowerCase();
  const m = medium.toLowerCase();
  const r = referrer.toLowerCase();
  const origin = s || r;

  if (/^(cpc|ppc|paid|paid_?search|paid_?social|display|ads?)$/.test(m)) return 'paid';
  if (/outbound|cold/.test(m) || OUTBOUND_SOURCE.test(s) || /(^|\.)tryexit1\.com$/.test(r)) return 'outbound';
  if (/email|newsletter/.test(m) || /email|newsletter/.test(s) || MAIL_HOST.test(r)) return 'email';
  // Before search: gemini.google.com is an assistant, not a Google search.
  if (AI.test(origin)) return 'ai_assistant';
  if (m === 'organic' || SEARCH.test(origin)) return 'organic_search';
  if (m === 'social' || SOCIAL.test(origin)) return 'social';
  if (origin) return 'referral';
  return 'direct';
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function toTouch(raw: RawTouch | null): AcquisitionTouch | null {
  if (!raw) return null;
  const s = str(raw.s);
  const m = str(raw.m);
  const r = str(raw.r);
  return {
    channel: classifyChannel(s, m, r),
    source: s || r || null,
    medium: m || null,
    campaign: str(raw.c) || null,
    landingPath: str(raw.l) || null,
    referrerHost: r || null,
    capturedAt: typeof raw.t === 'number' && Number.isFinite(raw.t) ? raw.t : null,
  };
}

/** The classified first and last touch plus the CTA placement, as stored at signup. */
export function readAcquisition(): AcquisitionPayload {
  let placement: string | null = null;
  let placementCampaign: string | null = null;
  try {
    const stored = JSON.parse(localStorage.getItem(PLACEMENT_KEY) || 'null');
    placement = str(stored?.p) || null;
    placementCampaign = str(stored?.c) || null;
  } catch {
    // No placement recorded.
  }
  let first: AcquisitionTouch | null = null;
  let last: AcquisitionTouch | null = null;
  try {
    first = toTouch(readCookie(FIRST));
    last = toTouch(readCookie(LAST));
  } catch {
    // Cookies unavailable.
  }
  return { first, last, placement, placementCampaign };
}
