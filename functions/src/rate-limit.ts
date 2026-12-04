type RateLimitRecord = { count: number; resetAtMs: number };

export type RateLimitDecision = {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  resetAfterSeconds: number;
  retryAfterSeconds?: number;
};

export type RateLimitOptions = {
  windowMs: number;
  maxKeys?: number;
};

type HeaderCapableResponse = {
  setHeader?: (name: string, value: string) => unknown;
  set?: (name: string, value: string) => unknown;
};

type RequestLike = {
  headers?: Record<string, unknown>;
  ip?: unknown;
  socket?: { remoteAddress?: unknown };
};

/**
 * Simple in-memory fixed-window rate limiter.
 *
 * Notes:
 * - Designed for Cloud Functions: low overhead, no external store.
 * - Limits are best-effort across instances (acceptable for a free product).
 */
export class FixedWindowRateLimiter {
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly map = new Map<string, RateLimitRecord>();

  constructor(options: RateLimitOptions) {
    this.windowMs = options.windowMs;
    this.maxKeys = options.maxKeys ?? 10_000;
  }

  /** `cost` lets one call spend more than one unit, for budgets measured in work done rather than calls. */
  consume(key: string, limit: number, nowMs: number = Date.now(), cost: number = 1): RateLimitDecision {
    const now = nowMs;
    const existing = this.map.get(key);
    const units = Number.isFinite(cost) && cost > 0 ? cost : 1;

    let record: RateLimitRecord;
    if (!existing || now > existing.resetAtMs) {
      record = { count: units, resetAtMs: now + this.windowMs };
      this.map.set(key, record);
      this.enforceMaxKeys();
    } else {
      existing.count += units;
      record = existing;
    }

    const allowed = record.count <= limit;
    const remaining = Math.max(0, limit - record.count);
    const resetAfterSeconds = Math.max(0, Math.ceil((record.resetAtMs - now) / 1000));

    return {
      allowed,
      limit,
      remaining,
      resetAtMs: record.resetAtMs,
      resetAfterSeconds,
      retryAfterSeconds: allowed ? undefined : resetAfterSeconds,
    };
  }

  resetForTests(): void {
    this.map.clear();
  }

  private enforceMaxKeys(): void {
    while (this.map.size > this.maxKeys) {
      const first = this.map.keys().next();
      if (first.done) {
        break;
      }
      this.map.delete(first.value);
    }
  }
}

function setHeaderCompat(res: HeaderCapableResponse, name: string, value: string): void {
  if (typeof res?.setHeader === 'function') {
    res.setHeader(name, value);
    return;
  }
  if (typeof res?.set === 'function') {
    res.set(name, value);
  }
}

export function applyRateLimitHeaders(
  res: HeaderCapableResponse,
  decision: RateLimitDecision
): void {
  // "Reset" is frequently expected as seconds-until-reset.
  const reset = String(decision.resetAfterSeconds);

  setHeaderCompat(res, 'RateLimit-Limit', String(decision.limit));
  setHeaderCompat(res, 'RateLimit-Remaining', String(decision.remaining));
  setHeaderCompat(res, 'RateLimit-Reset', reset);
  setHeaderCompat(
    res,
    'RateLimit',
    `limit=${decision.limit}, remaining=${decision.remaining}, reset=${reset}`
  );

  if (!decision.allowed && decision.retryAfterSeconds != null) {
    setHeaderCompat(res, 'Retry-After', String(decision.retryAfterSeconds));
  }
}

function getHeaderString(headers: Record<string, unknown> | undefined, name: string): string {
  if (!headers) {
    return '';
  }
  const v = headers[name];
  if (typeof v === 'string') {
    return v;
  }
  if (Array.isArray(v)) {
    const first = v[0];
    return typeof first === 'string' ? first : '';
  }
  return '';
}

// ---------------------------------------------------------------------------
// Client IP
//
// X-Forwarded-For is "what the caller sent, then one entry per proxy". Only
// the entries our own front ends appended can be trusted, and they are on the
// RIGHT. The leftmost entry is whatever the caller typed, so keying a rate
// limit on it lets a script rotate it per request.
//
// Our functions are reached two ways, and the trustworthy hop differs:
//
//   direct (cloudfunctions.net / run.app):  [forged...,] client
//   via Firebase Hosting (app.exit1.dev):   [forged...,] client, hosting proxy
//
// Measured 2026-12-04 from the badge function, which is only reachable through
// Hosting: Cloud Run logged a Google front end address (66.249.x, 74.125.x,
// 142.250.x, 192.178.x, 66.102.x, 64.233.x) as the connecting peer on every
// request, while the stored leftmost entry was a normal visitor address. On
// publicapi, called directly, the connecting peer was the caller itself.
//
// So: walk from the right and skip addresses that belong to our own front
// ends (Google's edge, Fastly, private ranges). The first address that is not
// one of them is the client. "Always take the last entry" would put every
// Hosting visitor on a handful of proxy addresses and rate limit them
// together; "always take the first" is the spoofable behaviour this replaces.
//
// What is left open, on purpose:
// - A caller whose own address is in a skipped range (Google Apps Script
//   egress is the realistic one) is treated as a proxy when it calls a
//   function directly, so the entry it forged to its left is used. Leaving the
//   range out instead would collapse all Hosting traffic onto it.
// - If Hosting ever connects from a range that is not listed, its visitors
//   share that address until it is added. TRUSTED_PROXY_CIDRS (comma separated
//   CIDRs) extends the list without a code change, and the one-line
//   "xff_shape" log below shows the hop layout each instance sees, without
//   logging any address.
// ---------------------------------------------------------------------------

type Cidr = { v6: boolean; words: number[]; bits: number };

const TRUSTED_PROXY_CIDRS_V4 = [
  // Private, loopback, link-local, CGNAT: never a real internet client.
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16',
  // Google front ends (observed in front of Hosting rewrites, plus the load balancer ranges).
  '64.233.160.0/19', '66.102.0.0/20', '66.249.64.0/19', '72.14.192.0/18', '74.125.0.0/16',
  '108.177.0.0/17', '142.250.0.0/15', '172.217.0.0/16', '172.253.0.0/16', '173.194.0.0/16',
  '192.178.0.0/15', '209.85.128.0/17', '216.58.192.0/19', '216.239.32.0/19',
  '35.191.0.0/16', '130.211.0.0/22',
  // Fastly (Firebase Hosting's CDN), from its published address list.
  '23.235.32.0/20', '43.249.72.0/22', '103.244.50.0/24', '103.245.222.0/23', '103.245.224.0/24',
  '104.156.80.0/20', '140.248.64.0/18', '140.248.128.0/17', '146.75.0.0/17', '151.101.0.0/16',
  '157.52.64.0/18', '167.82.0.0/17', '167.82.128.0/20', '167.82.160.0/20', '167.82.224.0/20',
  '172.111.64.0/18', '185.31.16.0/22', '199.27.72.0/21', '199.232.0.0/16',
];

const TRUSTED_PROXY_CIDRS_V6 = [
  '::1/128', 'fc00::/7', 'fe80::/10',
  // Google front ends: the IPv6 side of the IPv4 list above. From Google's
  // published goog.json (read 2026-12-05), keeping only the long-standing
  // service prefixes. 2600:1900::/29 is left out on purpose: it holds Cloud
  // customers' VMs, which are callers, not our proxies.
  '2001:4860::/32', '2404:6800::/32', '2607:f8b0::/32', '2800:3f0::/32', '2a00:1450::/32', '2c0f:fb50::/32',
  // Fastly.
  '2a04:4e40::/32', '2a04:4e42::/32',
];

function parseIpv4(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((o) => o > 255)) return null;
  return [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
}

function parseIpv6(text: string): number[] | null {
  if (!/^[0-9a-f:]+$/i.test(text) || text.indexOf(':') === -1) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toWords = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = toWords(halves[0]);
  const tail = halves.length === 2 ? toWords(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const gap = 8 - head.length - tail.length;
  if (gap < 1) return null;
  return [...head, ...new Array<number>(gap).fill(0), ...tail];
}

/** One X-Forwarded-For entry as an address. Strips a port, brackets and the IPv4-mapped prefix. */
function parseAddress(raw: string): { v6: boolean; words: number[] } | null {
  let text = raw.trim().toLowerCase();
  if (!text) return null;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracketed) text = bracketed[1];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (mapped) text = mapped[1];
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(text);
  if (v4WithPort) text = v4WithPort[1];
  const v4 = parseIpv4(text);
  if (v4) return { v6: false, words: v4 };
  const v6 = parseIpv6(text);
  if (v6) return { v6: true, words: v6 };
  return null;
}

function parseCidr(text: string): Cidr | null {
  const [addr, bitsText] = text.trim().split('/');
  const parsed = parseAddress(addr || '');
  if (!parsed) return null;
  const max = parsed.v6 ? 128 : 32;
  const bits = bitsText === undefined ? max : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  return { v6: parsed.v6, words: parsed.words, bits };
}

function inCidr(addr: { v6: boolean; words: number[] }, cidr: Cidr): boolean {
  if (addr.v6 !== cidr.v6) return false;
  let remaining = cidr.bits;
  for (let i = 0; i < addr.words.length && remaining > 0; i++) {
    const take = Math.min(16, remaining);
    const mask = (0xffff << (16 - take)) & 0xffff;
    if ((addr.words[i] & mask) !== (cidr.words[i] & mask)) return false;
    remaining -= take;
  }
  return true;
}

let trustedProxyCidrs: Cidr[] | null = null;

function getTrustedProxyCidrs(): Cidr[] {
  if (trustedProxyCidrs) return trustedProxyCidrs;
  const extra = (process.env.TRUSTED_PROXY_CIDRS || '').split(',').map((s) => s.trim()).filter(Boolean);
  trustedProxyCidrs = [...TRUSTED_PROXY_CIDRS_V4, ...TRUSTED_PROXY_CIDRS_V6, ...extra]
    .map(parseCidr)
    .filter((c): c is Cidr => c !== null);
  return trustedProxyCidrs;
}

/** For tests: re-read TRUSTED_PROXY_CIDRS. */
export function resetTrustedProxiesForTests(): void {
  trustedProxyCidrs = null;
  loggedXffShapes.clear();
}

/** True when the entry is one of our own front ends (or a private address), not a client. */
export function isTrustedProxyAddress(entry: string): boolean {
  const addr = parseAddress(entry);
  if (!addr) return false;
  return getTrustedProxyCidrs().some((cidr) => inCidr(addr, cidr));
}

const XFF_MAX_ENTRIES = 30;
const loggedXffShapes = new Set<string>();

// One line per distinct hop layout per instance, addresses left out. This is
// how to confirm after a deploy that Hosting traffic reads "client,proxy".
function logXffShapeOnce(flags: boolean[]): void {
  if (loggedXffShapes.size >= 12) return;
  const shape = flags.slice(-6).map((isProxy) => (isProxy ? 'proxy' : 'client')).join(',');
  const key = `${Math.min(flags.length, 7)}:${shape}`;
  if (loggedXffShapes.has(key)) return;
  loggedXffShapes.add(key);
  console.info(JSON.stringify({ message: 'xff_shape', hops: flags.length, shape }));
}

/**
 * The caller's address for rate limiting: the rightmost X-Forwarded-For entry
 * that is not one of our own front ends. See the block comment above for why
 * neither end of the header can be taken blindly.
 */
export function getClientIp(req: RequestLike): string {
  const xf = getHeaderString(req.headers, 'x-forwarded-for') || getHeaderString(req.headers, 'X-Forwarded-For');

  if (typeof xf === 'string' && xf.trim()) {
    // Proxies append on the right, so only the tail matters.
    const entries = xf.split(',').map((e) => e.trim()).filter(Boolean).slice(-XFF_MAX_ENTRIES);
    if (entries.length > 0) {
      const flags = entries.map(isTrustedProxyAddress);
      logXffShapeOnce(flags);
      for (let i = entries.length - 1; i >= 0; i--) {
        if (!flags[i]) return entries[i].slice(0, 64);
      }
      // Every hop is one of ours (a Google crawler coming through Hosting, or
      // a local call). The outermost one is the closest thing to a client.
      return entries[0].slice(0, 64);
    }
  }

  // No X-Forwarded-For: not behind Google's front end (emulator, tests).
  const xr = getHeaderString(req.headers, 'x-real-ip') || getHeaderString(req.headers, 'X-Real-Ip');
  if (typeof xr === 'string' && xr.trim()) {
    return xr.trim().slice(0, 64);
  }

  const ip = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
  return String(ip || 'unknown').slice(0, 64);
}
