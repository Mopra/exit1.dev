/**
 * GET /public/status and GET /public/status/<slug>: the state of the public
 * monitors straight from the runner's memory. Open to the internet, read only,
 * and nothing in here touches Firestore, BigQuery or the disk.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Snapshot } from './public-status-tracker.js';

export const PUBLIC_STATUS_PATH = '/public/status';
export const CACHE_CONTROL = 'public, max-age=15';
export const RATE_WINDOW_MS = 60_000;
/** The full list is about 70 KB, so it gets a tighter limit than one monitor. */
export const LIST_LIMIT = 120;
/** The website's servers may read every page's monitor in one build. */
export const MONITOR_LIMIT = 900;
export const IP_TABLE_MAX = 20_000;

const BASE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'X-Content-Type-Options': 'nosniff',
} as const;

export function isPublicStatusUrl(url: string | undefined): boolean {
  if (!url?.startsWith(PUBLIC_STATUS_PATH)) return false;
  const next = url[PUBLIC_STATUS_PATH.length];
  return next === undefined || next === '/' || next === '?';
}

/** '' for the list, the slug for one monitor, null for a path that is neither. */
export function parseTarget(url: string): string | null {
  const rest = url.slice(PUBLIC_STATUS_PATH.length).split('?')[0].replace(/^\//, '');
  try {
    const slug = decodeURIComponent(rest);
    return slug.includes('/') ? null : slug;
  } catch {
    return null;
  }
}

/** Weak: two bodies with one tag may differ in generatedAt and nothing else. */
const weakTag = (content: string): string =>
  `W/"${createHash('sha1').update(content).digest('base64url')}"`;

export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const bare = (t: string) => t.trim().replace(/^W\//, '');
  return header.split(',').some((t) => bare(t) === bare(etag));
}

type Body = { text: string; etag: string };

export interface HandlerOptions {
  /** The newest snapshot, renewed every few seconds by the sweep. */
  getSnapshot: () => Snapshot | null;
  clientIp: (req: IncomingMessage) => string;
  now?: () => number;
}

/** Fixed window per sender, same shape as the one in heartbeat-forward.ts. */
function createLimiter(limit: number, now: () => number) {
  const table = new Map<string, { count: number; resetAt: number }>();
  return (ip: string): boolean => {
    const t = now();
    const entry = table.get(ip);
    if (entry && entry.resetAt > t) return ++entry.count > limit;
    // Delete first, so the renewed entry moves to the young end of the Map.
    table.delete(ip);
    if (table.size >= IP_TABLE_MAX) {
      for (const [k, v] of table) if (v.resetAt <= t) table.delete(k);
      if (table.size >= IP_TABLE_MAX) {
        const oldest = table.keys().next().value;
        if (oldest !== undefined) table.delete(oldest);
      }
    }
    table.set(ip, { count: 1, resetAt: t + RATE_WINDOW_MS });
    return false;
  };
}

export function createPublicStatusHandler(opts: HandlerOptions) {
  const now = opts.now ?? Date.now;
  const listLimited = createLimiter(LIST_LIMIT, now);
  const monitorLimited = createLimiter(MONITOR_LIMIT, now);
  // The serialized list, kept for as long as its snapshot is the newest one.
  let list: { from: Snapshot; body: Body } | null = null;

  function listBody(snap: Snapshot): Body {
    if (list?.from !== snap) {
      const monitors = JSON.stringify(Object.fromEntries(snap.monitors));
      list = {
        from: snap,
        body: { text: `{"generatedAt":${snap.generatedAt},"monitors":${monitors}}`, etag: weakTag(monitors) },
      };
    }
    return list.body;
  }

  function monitorBody(snap: Snapshot, slug: string): Body | null {
    const monitor = snap.monitors.get(slug);
    if (!monitor) return null;
    const rest = { slug, ...monitor };
    return {
      text: JSON.stringify({ generatedAt: snap.generatedAt, ...rest }),
      etag: weakTag(JSON.stringify(rest)),
    };
  }

  return function handle(req: IncomingMessage, res: ServerResponse): void {
    const method = req.method ?? 'GET';
    const send = (status: number, text: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, {
        ...BASE_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(text)),
        ...headers,
      });
      res.end(method === 'HEAD' ? undefined : text);
    };
    const fail = (status: number, error: string, headers: Record<string, string> = {}) =>
      send(status, JSON.stringify({ error }), { 'Cache-Control': 'no-store', ...headers });

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        ...BASE_HEADERS,
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? 'If-None-Match',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      fail(405, 'method_not_allowed', { Allow: 'GET, HEAD, OPTIONS' });
      return;
    }

    const target = parseTarget(req.url ?? PUBLIC_STATUS_PATH);
    if ((target === '' ? listLimited : monitorLimited)(opts.clientIp(req))) {
      fail(429, 'rate_limited', { 'Retry-After': '60' });
      return;
    }

    const snap = opts.getSnapshot();
    if (!snap) {
      fail(503, 'starting', { 'Retry-After': '5' });
      return;
    }
    const body = target === '' ? listBody(snap) : target === null ? null : monitorBody(snap, target);
    if (!body) {
      fail(404, 'not_found');
      return;
    }

    const headers = {
      'Cache-Control': CACHE_CONTROL,
      ETag: body.etag,
      'Access-Control-Expose-Headers': 'ETag',
    };
    if (etagMatches(req.headers['if-none-match'], body.etag)) {
      res.writeHead(304, { ...BASE_HEADERS, ...headers });
      res.end();
      return;
    }
    send(200, body.text, headers);
  };
}
