// functions/src/badge.ts

import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { firestore } from "./init";
import { FixedWindowRateLimiter, applyRateLimitHeaders, getClientIp } from "./rate-limit";
import { renderBadgeSvg, badgeLabel, type BadgeType, type BadgeData } from "./badge-svg";
import { trackBadgeView } from "./badge-analytics";
import { UPTIME_RETRY_TTL_MS } from "./time-weighted-uptime-sql";
import { publicMaintenance } from "./status-page-maintenance";
import type { Response } from "express";

const BADGE_RATE_LIMIT_PER_MIN = 60;
const CACHE_MAX_AGE = 300; // 5 minutes
const ERROR_CACHE_MAX_AGE = 60; // 1 minute for error badges
const MEM_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes — matches CDN s-maxage

/** Tiers that may hide the exit1 branding on badges. Legacy values ('agency', 'scale',
 *  'premium') kept so old cached check docs still resolve correctly before the next recompute. */
const PAID_TIERS = new Set(['indie', 'nano', 'pro', 'agency', 'scale', 'premium']);

const badgeRateLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 20_000 });

// ---------------------------------------------------------------------------
// In-memory caches (per function instance) — eliminates redundant Firestore
// reads and BigQuery queries between CDN cache misses.
// ---------------------------------------------------------------------------
type CacheEntry<T> = { value: T; expiresAt: number };

const checkCache = new Map<string, CacheEntry<FirebaseFirestore.DocumentData | null>>();
/** pct null = unknown. complete false = the lookup failed, so keep it only briefly. */
type UptimeLookup = { pct: number | null; complete: boolean };
const uptimeCache = new Map<string, CacheEntry<UptimeLookup>>();

function getOrExpire<T>(map: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return undefined;
  }
  return entry.value;
}

function setCache<T>(map: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number = MEM_CACHE_TTL_MS): void {
  // Cap map size to prevent unbounded memory growth across long-lived instances
  if (map.size >= 2_000) {
    const oldest = map.keys().next().value!;
    map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function sendSvg(res: Response, svg: string, maxAge: number): void {
  res.set('Content-Type', 'image/svg+xml');
  // The badge is served from the app origin and carries a customer-chosen
  // label. Opened as a page it must not be able to run script or load anything.
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', `public, max-age=${maxAge}, s-maxage=${maxAge}`);
  res.status(200).send(svg);
}

const VALID_TYPES = new Set<BadgeType>(['status', 'uptime', 'response']);

/** Cached check doc, or null when the id does not exist. One Firestore read per id per 5 minutes per instance. */
async function loadCheck(checkId: string): Promise<FirebaseFirestore.DocumentData | null> {
  let check = getOrExpire(checkCache, checkId);
  if (check === undefined) {
    const checkDoc = await firestore.collection('checks').doc(checkId).get();
    check = checkDoc.exists ? checkDoc.data()! : null;
    setCache(checkCache, checkId, check);
  }
  return check;
}

export const badge = onRequest({
  cors: true,
  maxInstances: 10,
  memory: '256MiB',
  timeoutSeconds: 30,
}, async (req, res) => {
  // Only GET
  if (req.method !== 'GET') {
    res.status(405).send('Method not allowed');
    return;
  }

  // Rate limit by IP
  const clientIp = getClientIp(req);
  const decision = badgeRateLimiter.consume(`badge:${clientIp}`, BADGE_RATE_LIMIT_PER_MIN);
  applyRateLimitHeaders(res, decision);
  if (!decision.allowed) {
    res.status(429).send('Rate limit exceeded');
    return;
  }

  // Parse route: /v1/badge/{checkId}
  const segments = (req.path || '').split('/').filter(Boolean);
  if (segments.length < 3 || segments[0] !== 'v1' || segments[1] !== 'badge') {
    sendSvg(res, renderBadgeSvg('status', { name: 'unknown', status: 'unknown' }), ERROR_CACHE_MAX_AGE);
    return;
  }

  const checkId = segments[2];
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(checkId)) {
    sendSvg(res, renderBadgeSvg('status', { name: 'unknown', status: 'unknown' }), ERROR_CACHE_MAX_AGE);
    return;
  }
  const type = (VALID_TYPES.has(req.query.type as BadgeType) ? req.query.type : 'status') as BadgeType;
  const wantsBrandingHidden = req.query.branding === 'false' || req.query.branding === '0';

  // Serve JavaScript embed: /v1/badge/{checkId}/embed.js
  if (segments.length >= 4 && segments[3] === 'embed.js') {
    const brandingStr = wantsBrandingHidden ? '&branding=false' : '';
    const badgeUrl = `https://app.exit1.dev/v1/badge/${checkId}?type=${type}${brandingStr}`;
    const js = '(function(){' +
      'var s=document.currentScript;' +
      'var a=document.createElement("a");' +
      // Tagged so badge clicks show up as their own source (BadgeEmbed.tsx
      // uses the same tags in the HTML and Markdown snippets).
      'a.href="https://exit1.dev/?utm_source=badge&utm_medium=embed";' +
      'a.target="_blank";' +
      'a.rel="noopener";' +
      'var i=document.createElement("img");' +
      'i.src="' + badgeUrl + '";' +
      `i.alt="${type === 'uptime' ? 'exit1 uptime badge, last 30 days' : 'exit1 status badge'}";` +
      'i.style.display="block";' +
      'a.appendChild(i);' +
      's.parentNode.insertBefore(a,s);' +
      '})();';
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', `public, max-age=${CACHE_MAX_AGE}, s-maxage=${CACHE_MAX_AGE}`);
    res.status(200).send(js);
    // Track embed.js loads for checks that exist only. Without this lookup any
    // made-up id queued a BigQuery row. The lookup is the same cached read the
    // image request that follows needs anyway.
    try {
      const embedCheck = await loadCheck(checkId);
      if (embedCheck) {
        trackBadgeView({
          checkId, userId: embedCheck.userId || '', badgeType: type, embed: true,
          referrer: req.headers.referer || req.headers.referrer as string || null,
          userAgent: req.headers['user-agent'] || null,
          clientIp,
        });
      }
    } catch (err) {
      logger.warn('Badge: embed analytics lookup failed for', checkId, err);
    }
    return;
  }

  try {
    // Read check from Firestore (with in-memory cache)
    const check = await loadCheck(checkId);
    if (!check) {
      sendSvg(res, renderBadgeSvg('status', { name: 'unknown', status: 'unknown' }), ERROR_CACHE_MAX_AGE);
      return;
    }

    // Domain-only checks track RDAP expiry, not uptime — there's no meaningful
    // status/uptime/response value to render. Refuse with the unknown badge so
    // users notice they've embedded the wrong check type.
    if (check.type === 'domain') {
      sendSvg(res, renderBadgeSvg('status', { name: badgeLabel(check), status: 'unknown' }), ERROR_CACHE_MAX_AGE);
      return;
    }

    // Determine branding: only paid tiers can hide it
    const branding = wantsBrandingHidden && PAID_TIERS.has(check.userTier) ? false : true;

    const badgeData: BadgeData = {
      name: badgeLabel(check),
      status: (check.status as BadgeData['status']) || 'unknown',
      detailedStatus: check.detailedStatus,
      maintenanceMode: publicMaintenance(check, Date.now()).current !== null,
      disabled: check.disabled || false,
      responseTime: check.responseTime,
    };

    // For uptime badge, fetch 30-day time-weighted uptime from BigQuery (with in-memory cache)
    let maxAge = CACHE_MAX_AGE;
    if (type === 'uptime') {
      let lookup = getOrExpire(uptimeCache, checkId);
      if (!lookup) {
        try {
          const { getLast30DaysUptime } = await import('./time-weighted-uptime.js');
          const { uptime, incomplete } = await getLast30DaysUptime([checkId], check.userId);
          lookup = { pct: uptime.get(checkId)?.uptimePercentage ?? null, complete: !incomplete.has(checkId) };
        } catch (err) {
          logger.warn('Badge: failed to fetch uptime for', checkId, err);
          lookup = { pct: null, complete: false };
        }
        setCache(uptimeCache, checkId, lookup, lookup.complete ? MEM_CACHE_TTL_MS : UPTIME_RETRY_TTL_MS);
      }
      badgeData.uptimePercentage = lookup.pct;
      if (!lookup.complete) maxAge = ERROR_CACHE_MAX_AGE;
    }

    sendSvg(res, renderBadgeSvg(type, badgeData, branding), maxAge);

    // Track badge view (fire-and-forget, never blocks response)
    trackBadgeView({
      checkId, userId: check.userId || '', badgeType: type, embed: false,
      referrer: req.headers.referer || req.headers.referrer as string || null,
      userAgent: req.headers['user-agent'] || null,
      clientIp,
    });
  } catch (err) {
    logger.error('Badge: error serving badge for', checkId, err);
    sendSvg(res, renderBadgeSvg('status', { name: 'unknown', status: 'unknown' }), ERROR_CACHE_MAX_AGE);
  }
});
