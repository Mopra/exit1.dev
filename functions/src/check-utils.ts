import * as logger from "firebase-functions/logger";
import http from "http";
import https from "https";
import net from "net";
import tls from "tls";
import dgram from "dgram";
import zlib from "zlib";
import crypto from "crypto";
import { execFile } from "child_process";
import { Website } from "./types";
import { CONFIG } from "./config";
import { getDefaultExpectedStatusCodes, getDefaultHttpMethod } from "./check-defaults";
import { insertCheckHistory, BigQueryCheckHistory } from './bigquery';
import { certificateValidity } from './certificate-validity';
import { checkSecurityAndExpiry } from './security-utils.js';
import { buildTargetMetadataBestEffort, extractEdgeHints, TargetMetadata } from "./target-metadata";
import { cachedLookup } from "./dns-cache";
import dns from "dns/promises";
import { DnsRecordType } from "./types";
import { normalizeDnsValues } from "./dns-normalize";
import {
  BODY_SILENCE_MS, BODY_SNIPPET_BYTES, bodyReadLimit, earlyOutcomeTest, evaluateResponseValidation,
  hasBodyRules, whyNoBodyPossible, type BodyCut,
} from "./response-validation";
import { keepsCustomHeaders } from "./redirect-headers-policy";
import type { RuleCheck } from "./unsettled-rule-policy";
import { detectWafBlock, describeWafBlock, mayBeWafResponse } from "./waf-block";
import {
  describeProbeBlock,
  isConnectStageFailure,
  probeBlockerFor,
  withBlockerReroute,
  type LookupFn,
} from "./probe-blockers";
import {
  assertPublicHost,
  blockedPeerError,
  guardedSystemLookupOption,
  isBlockedAddressError,
  resolvePublicAddress,
  withSsrfGuard,
} from "./ssrf-guard";

// DNS lookup for HTTP probes: cached c-ares, with addresses that are known to
// drop our probes swapped for a working one (see probe-blockers.ts), and
// private or local addresses refused (see ssrf-guard.ts). The guard is the
// outer layer so it judges the address the socket will really dial.
const probeLookup = withSsrfGuard(withBlockerReroute(cachedLookup as LookupFn));

async function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  try {
    return await Promise.race([
      promise,
      new Promise<T | undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
    ]);
  } catch {
    return undefined;
  }
}

type CheckTimings = {
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  totalMs: number;
};

type HttpRequestResult = {
  statusCode: number;
  statusMessage?: string;
  headers: Headers;
  /** The first BODY_SNIPPET_BYTES of the body. The only part that may be stored or sent on. */
  bodySnippet?: string;
  /** All that was read, for the text and JSON rules. Longer than bodySnippet only when asked for. */
  body?: string;
  /** Set when `body` is only the start of the response. */
  bodyCut?: BodyCut;
  /** True when the body was read (bodySnippet may still be undefined for an empty body). */
  bodyRead: boolean;
  timings: CheckTimings;
  url: string;
  usedMethod: string;
  usedRange: boolean;
  peerCertificate?: tls.PeerCertificate;
};

/**
 * Convert a raw Node.js TLS peer certificate into the app's SSL data format.
 * Mirrors the processing logic in checkSSLCertificate (security-utils.ts).
 */
const processPeerCertificate = (
  cert: tls.PeerCertificate,
  hostname: string
): {
  valid: boolean;
  issuer?: string;
  subject?: string;
  validFrom?: number;
  validTo?: number;
  daysUntilExpiry?: number;
  error?: string;
} | null => {
  if (!cert || Object.keys(cert).length === 0) return null;
  const validFrom = new Date(cert.valid_from).getTime();
  const validTo = new Date(cert.valid_to).getTime();
  const { valid, daysUntilExpiry, error } = certificateValidity(validFrom, validTo, Date.now());

  return {
    valid,
    issuer: cert.issuer?.CN || cert.issuer?.O || "Unknown",
    subject: cert.subject?.CN || cert.subject?.O || hostname,
    validFrom,
    validTo,
    daysUntilExpiry,
    ...(error ? { error } : {}),
  };
};

type SocketCheckResult = {
  status: 'online' | 'offline' | 'degraded';
  responseTime: number;
  statusCode: number;
  error?: string;
  timings?: CheckTimings;
  detailedStatus?: 'UP' | 'DOWN' | 'DEGRADED';
  sslCertificate?: Website["sslCertificate"];
  securityMetadataLastChecked?: number;
  targetHostname?: string;
  targetIp?: string;
  targetIpsJson?: string;
  targetIpFamily?: number;
  targetCountry?: string;
  targetRegion?: string;
  targetCity?: string;
  targetLatitude?: number;
  targetLongitude?: number;
  targetAsn?: string;
  targetOrg?: string;
  targetIsp?: string;
  targetMetadataLastChecked?: number;
  pingTtl?: number;
  pingPacketLoss?: number; // percentage 0-100
};

const parseSocketTarget = (rawUrl: string, protocol: 'tcp:' | 'udp:') => {
  const urlObj = new URL(rawUrl);
  if (urlObj.protocol !== protocol) {
    throw new Error(`Invalid protocol for ${protocol} check`);
  }
  if (!urlObj.hostname || !urlObj.port) {
    throw new Error('Host and port are required');
  }
  const port = Number(urlObj.port);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error('Port must be between 1 and 65535');
  }
  return { hostname: urlObj.hostname, port };
};

const RANGE_HEADER_VALUE = "bytes=0-0";
// How long a probe waits for the part of a body after the first
// BODY_SNIPPET_BYTES. A response that keeps the connection open (a stream)
// is judged on what came in, it does not run into the check timeout.
const BODY_REST_TIMEOUT_MS = 5_000;

const shouldRetryRange = (statusCode: number): boolean =>
  statusCode === 400 ||
  statusCode === 403 ||
  statusCode === 405 ||
  statusCode === 406 ||
  statusCode === 416 ||
  statusCode === 501;

const shouldFallbackToHead = (statusCode: number): boolean =>
  statusCode === 405 || statusCode === 501;

const getHttpsFallbackUrl = (rawUrl: string): string | null => {
  try {
    const urlObj = new URL(rawUrl);
    if (urlObj.protocol !== "http:") return null;
    urlObj.protocol = "https:";
    return urlObj.toString();
  } catch {
    return null;
  }
};

const shouldFallbackToHttps = (error: unknown): boolean => {
  const code = (error as { code?: string | number })?.code;
  if (typeof code === "string") {
    if (code.startsWith("HPE_")) {
      return true;
    }
    return [
      "ECONNREFUSED",
      "ECONNRESET",
      "EHOSTUNREACH",
      "ENOTFOUND",
      "ETIMEDOUT",
      "EPIPE",
    ].includes(code);
  }
  if (error instanceof Error && (/timeout/i.test(error.message) || /parse error/i.test(error.message))) {
    return true;
  }
  return false;
};

const headersFromNode = (rawHeaders: http.IncomingHttpHeaders): Headers => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof value === "string") {
      headers.set(key, value);
    } else if (Array.isArray(value)) {
      headers.set(key, value.join(", "));
    }
  }
  return headers;
};

type BodyRead = {
  snippet?: string;
  body?: string;
  cut?: BodyCut;
  firstByteAt: number;
  /** When the snippet was in. Response time counts to here, however much more is read. */
  snippetAt: number;
};

/** The decompressor for a response that came back compressed although we ask for identity. */
const bodyDecoder = (contentEncoding: string | undefined): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined => {
  switch (contentEncoding?.trim().toLowerCase()) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      return undefined;
  }
};

// Accumulates chunks until maxBytes, end-of-body or a settled outcome, then
// aborts the download. Reading across chunks (not just the first one) matters
// for chunked-transfer responses, where containsText/jsonPath targets can
// arrive split mid-document.
//
// maxBytes counts decompressed bytes, so a small compressed body can not grow
// without end in memory. Only reads for a text or JSON rule (maxBytes above
// BODY_SNIPPET_BYTES) are decompressed.
const readBodySnippet = (
  res: http.IncomingMessage,
  maxBytes: number,
  fallbackFirstByteAt: number,
  // Called once when the snippet is in and more is wanted. Returns how long
  // the rest may take.
  onSnippet: () => number,
  // True when the part read so far already decides the rules.
  isSettled?: (bodySoFar: string) => boolean
): Promise<BodyRead> =>
  new Promise((resolve) => {
    const readsRest = maxBytes > BODY_SNIPPET_BYTES;
    let decoder = readsRest ? bodyDecoder(res.headers["content-encoding"]) : undefined;
    let resolved = false;
    let firstByteAt: number | undefined;
    let snippetAt: number | undefined;
    let endedAt: number | undefined;
    let brokeOff = false;
    let restTimer: NodeJS.Timeout | undefined;
    // Bytes as sent. Kept only until the decoder gives its first output.
    let undecoded: Buffer[] = [];
    let wireBytes = 0;
    let lastDataAt = 0;
    let moreAfterSnippet = false;
    let chunks: Buffer[] = [];
    let totalBytes = 0;
    // The rules look at the body each time it has doubled. That keeps the work
    // in proportion to the size, and a phrase split over chunks is no special case.
    let nextLookAt = BODY_SNIPPET_BYTES;

    const cleanup = () => {
      if (restTimer) clearTimeout(restTimer);
      res.removeListener("data", onData);
      res.removeListener("end", onEnd);
      res.removeListener("error", onError);
      decoder?.destroy();
    };

    const finish = (end: "complete" | BodyCut["why"]) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      const finishedAt = endedAt ?? Date.now();
      if (chunks.length === 0) {
        // Compressed bytes came in but none of them could be unpacked before we
        // stopped, or the connection broke off right after the headers: an
        // empty start of a response, not an empty response.
        const nothingUnpacked = end !== "complete";
        resolve({
          ...(nothingUnpacked ? { body: "", cut: { bytes: wireBytes, why: end } } : {}),
          firstByteAt: firstByteAt ?? fallbackFirstByteAt,
          snippetAt: snippetAt ?? finishedAt,
        });
        return;
      }
      const read = Buffer.concat(chunks).subarray(0, maxBytes);
      const body = new TextDecoder().decode(read);
      resolve({
        body,
        snippet: read.length > BODY_SNIPPET_BYTES
          ? new TextDecoder().decode(read.subarray(0, BODY_SNIPPET_BYTES))
          : body,
        cut: end === "complete" ? undefined : { bytes: read.length, why: end },
        firstByteAt: firstByteAt ?? fallbackFirstByteAt,
        snippetAt: snippetAt ?? finishedAt,
      });
    };

    const stop = (end: "complete" | BodyCut["why"]) => {
      finish(end);
      res.destroy();
    };

    const keep = (chunk: Buffer) => {
      if (resolved) return;
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes >= maxBytes) {
        // A body of exactly maxBytes is whole, if the server said its length.
        const whole = !decoder && totalBytes === maxBytes && Number(res.headers["content-length"]) === maxBytes;
        stop(whole ? "complete" : "limit");
      } else if (isSettled && totalBytes >= nextLookAt) {
        nextLookAt = totalBytes * 2;
        const soFar = Buffer.concat(chunks);
        chunks = [soFar];
        if (isSettled(new TextDecoder().decode(soFar))) stop("limit");
      }
    };

    // The body is not what its Content-Encoding says, or decodes to nothing:
    // judge the bytes as they were sent.
    const keepUndecoded = () => {
      decoder = undefined;
      const raw = Buffer.concat(undecoded);
      undecoded = [];
      if (raw.length > 0) keep(raw);
    };

    const onData = (chunk: Buffer) => {
      if (resolved) return;
      lastDataAt = Date.now();
      moreAfterSnippet = snippetAt !== undefined;
      if (firstByteAt === undefined) firstByteAt = lastDataAt;
      wireBytes += chunk.length;
      if (readsRest && wireBytes >= BODY_SNIPPET_BYTES && snippetAt === undefined) {
        snippetAt = Date.now();
        restTimer = setTimeout(
          // With little of the total time left the snippet itself is recent, so
          // only bytes that came after it show that the page is still coming.
          () => stop(moreAfterSnippet && Date.now() - lastDataAt < BODY_SILENCE_MS ? "slow" : "broken"),
          onSnippet()
        );
      }
      if (!decoder) {
        keep(chunk);
        return;
      }
      if (wireBytes > maxBytes) {
        stop("limit");
        return;
      }
      if (totalBytes === 0) undecoded.push(chunk);
      if (!decoder.write(chunk)) {
        res.pause();
        decoder.once("drain", () => res.resume());
      }
    };

    const onEnd = () => {
      endedAt = Date.now();
      if (decoder) decoder.end();
      else finish("complete");
    };
    const onError = () => {
      endedAt = Date.now();
      brokeOff = true;
      if (decoder) decoder.end();
      else finish("broken");
    };

    decoder?.on("data", (chunk: Buffer) => {
      undecoded = [];
      keep(chunk);
    });
    decoder?.once("end", () => {
      if (totalBytes === 0) keepUndecoded();
      // Not finish(): the compressed data can be complete while the response
      // keeps sending, and only stop() closes that connection.
      stop(brokeOff ? "broken" : "complete");
    });
    // Stays attached: an error after the read was settled must not be unhandled.
    decoder?.on("error", () => {
      if (resolved) return;
      if (totalBytes > 0) {
        stop("broken");
        return;
      }
      keepUndecoded();
      if (endedAt !== undefined) finish(brokeOff ? "broken" : "complete");
      else res.resume();
    });

    res.on("data", onData);
    res.once("end", onEnd);
    res.once("error", onError);
  });

// Request framing belongs to the HTTP client. A customer value here could
// desync the request against whatever front end the target sits behind.
const PROBE_FRAMING_HEADERS = new Set(['content-length', 'transfer-encoding', 'connection']);
const PROBE_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/**
 * The customer's request headers, reduced to what a probe may send: string
 * names and values only (a check doc can hold anything), and no framing
 * headers. `Host` stays: probing an origin by IP with the site's Host header
 * is a normal way to monitor a server behind a CDN.
 */
export function sanitizeProbeHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return out;
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value !== 'string' || !name) continue;
    if (PROBE_FRAMING_HEADERS.has(name.trim().toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

/**
 * The headers for one probe request, with Content-Length set from the body we
 * send. The customer's own value was dropped by sanitizeProbeHeaders, and
 * without one Node sends the body chunked, which some servers and WAFs refuse
 * (411 or 400).
 */
export function withBodyLength(headers: Record<string, string>, body?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.trim().toLowerCase() !== 'content-length') out[name] = value;
  }
  if (body) out['Content-Length'] = String(Buffer.byteLength(body));
  return out;
}

export const performHttpRequest = async ({
  url,
  method,
  headers,
  body,
  useRange,
  readBody,
  maxBodyBytes = BODY_SNIPPET_BYTES,
  isBodySettled,
  totalTimeoutMs,
  onResolved,
  ignoreSslErrors,
}: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  useRange: boolean;
  readBody: boolean;
  /** How much of the body to read, see bodyReadLimit. */
  maxBodyBytes?: number;
  /** Ends the read before maxBodyBytes, see earlyOutcomeTest. */
  isBodySettled?: (bodySoFar: string) => boolean;
  totalTimeoutMs: number;
  // Reports the IP this request actually talked to, as observed on the socket.
  // Fires before the response (and before a connect-stage error), so failure
  // paths get it too — that's the whole point: an EHOSTUNREACH alert should
  // name the IP that was unreachable, not a cached one from days ago.
  onResolved?: (ip: string, family: number) => void;
  // Accept any certificate. The cert is still captured for display.
  ignoreSslErrors?: boolean;
}): Promise<HttpRequestResult> => {
  const urlObj = new URL(url);
  // IP literals skip the lookup, so the SSRF guard has to judge them here.
  // Runs for the first request and for every redirect hop.
  assertPublicHost(urlObj.hostname);
  const transport = urlObj.protocol === "https:" ? https : http;
  const usedMethod = method.toUpperCase();
  const requestHeaders = withBodyLength(headers, body);

  if (useRange && usedMethod === "GET") {
    requestHeaders.Range = RANGE_HEADER_VALUE;
  }

  const startTime = Date.now();
  let dnsAt: number | undefined;
  let connectAt: number | undefined;
  let secureAt: number | undefined;
  let responseAt: number | undefined;
  let firstByteAt: number | undefined;
  let totalTimeoutId: NodeJS.Timeout | undefined;
  // IP-literal hosts skip DNS entirely (no "lookup" event fires), so start at
  // CONNECT — otherwise a connect-stage timeout is mislabeled as a "DNS timeout".
  let currentStage: "DNS" | "CONNECT" | "TLS" | "TTFB" =
    net.isIP(urlObj.hostname) ? "CONNECT" : "DNS";
  let capturedCert: tls.PeerCertificate | undefined;

  const setStage = (stage: "DNS" | "CONNECT" | "TLS" | "TTFB") => {
    currentStage = stage;
  };

  const clearTimers = () => {
    if (totalTimeoutId) clearTimeout(totalTimeoutId);
  };
  // Set while the rest of a long body is read, see readBodySnippet.
  let readingRest = false;

  return await new Promise<HttpRequestResult>((resolve, reject) => {
    const abortWithStage = (stage: string, timeoutMs: number) => {
      const err = new Error(`${stage} timeout after ${timeoutMs}ms`);
      (err as Error & { stage?: string }).stage = stage;
      req.destroy(err);
    };

    totalTimeoutId = setTimeout(() => abortWithStage(currentStage, totalTimeoutMs), totalTimeoutMs);

    // Observe the lookup here, not only on the socket's "lookup" event: a DNS
    // cache hit answers before the "socket" listener below is attached, so the
    // event is missed, the stage stays DNS and the failing IP is never
    // reported. That mislabeled connect timeouts as "DNS timeout".
    const requestLookup: LookupFn = (hostname, options, callback) => {
      probeLookup(hostname, options, (err, address, family) => {
        if (!err) {
          const first = Array.isArray(address) ? address[0] : { address, family: family ?? 0 };
          dnsAt ??= Date.now();
          if (currentStage === "DNS") setStage("CONNECT");
          if (first?.address && onResolved) {
            onResolved(first.address, first.family || net.isIP(first.address) || 4);
          }
        }
        callback(err, address, family);
      });
    };

    const req = transport.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: `${urlObj.pathname}${urlObj.search}`,
        method: usedMethod,
        headers: requestHeaders,
        agent: false,
        lookup: requestLookup as unknown as typeof import("dns").lookup,
        ...(ignoreSslErrors ? { rejectUnauthorized: false } : {}),
      },
      async (res) => {
        responseAt = Date.now();

        let bodyResult: BodyRead | undefined;
        if (readBody) {
          bodyResult = await readBodySnippet(res, maxBodyBytes, responseAt, () => {
            // The target has answered. From here the rest of the body has its
            // own timer, inside what is left of the total time.
            clearTimers();
            readingRest = true;
            return Math.max(0, Math.min(BODY_REST_TIMEOUT_MS, startTime + totalTimeoutMs - Date.now()));
          }, isBodySettled);
          firstByteAt = bodyResult.firstByteAt;
        } else {
          firstByteAt = responseAt;
          res.destroy();
        }

        clearTimers();

        const ttfbStart = secureAt ?? connectAt ?? dnsAt ?? startTime;
        const timings: CheckTimings = {
          dnsMs: dnsAt ? dnsAt - startTime : 0,
          connectMs: connectAt && (dnsAt || startTime) ? connectAt - (dnsAt || startTime) : undefined,
          tlsMs: secureAt && connectAt ? secureAt - connectAt : undefined,
          ttfbMs: firstByteAt ? firstByteAt - ttfbStart : undefined,
          totalMs: (bodyResult?.snippetAt ?? Date.now()) - startTime,
        };

        resolve({
          statusCode: res.statusCode || 0,
          statusMessage: res.statusMessage,
          headers: headersFromNode(res.headers),
          bodySnippet: bodyResult?.snippet,
          body: bodyResult?.body,
          bodyCut: bodyResult?.cut,
          bodyRead: readBody,
          timings,
          url,
          usedMethod,
          usedRange: Boolean(useRange && usedMethod === "GET"),
          peerCertificate: capturedCert,
        });
      }
    );

    // IP literals never fire "lookup" — report the host itself as the target.
    if (onResolved && net.isIP(urlObj.hostname)) {
      onResolved(urlObj.hostname, net.isIP(urlObj.hostname));
    }

    req.on("socket", (socket) => {
      socket.once("lookup", (err, address, family) => {
        dnsAt ??= Date.now();
        if (currentStage === "DNS") setStage("CONNECT");
        if (!err && address && onResolved) {
          onResolved(address, typeof family === "number" ? family : (net.isIP(address) || 4));
        }
      });

      socket.once("connect", () => {
        // Backstop for the SSRF guard: never talk to a private or local peer,
        // however the socket got there.
        const blockedPeer = blockedPeerError(urlObj.hostname, socket.remoteAddress);
        if (blockedPeer) {
          req.destroy(blockedPeer);
          return;
        }
        connectAt = Date.now();
        // remoteAddress is authoritative — it's the peer we're actually
        // speaking to (matters for happy-eyeballs / multi-A-record hosts).
        if (onResolved && socket.remoteAddress) {
          onResolved(socket.remoteAddress, socket.remoteFamily === "IPv6" ? 6 : 4);
        }
        if (urlObj.protocol === "https:") {
          setStage("TLS");
        } else {
          setStage("TTFB");
        }
      });

      socket.once("secureConnect", () => {
        secureAt = Date.now();
        setStage("TTFB");
        const cert = (socket as tls.TLSSocket).getPeerCertificate();
        if (cert && Object.keys(cert).length > 0) {
          capturedCert = cert;
        }
      });
    });

    req.on("error", (error) => {
      clearTimers();
      // The target answered and the snippet is in. A connection lost after that
      // ends the body early (readBodySnippet settles it), it is no failed request.
      if (readingRest) return;
      reject(error);
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
};

const hasTargetGeo = (geo?: TargetMetadata["geo"]): boolean => {
  if (!geo) return false;
  return Boolean(
    geo.country ||
    geo.region ||
    geo.city ||
    typeof geo.latitude === "number" ||
    typeof geo.longitude === "number" ||
    geo.asn ||
    geo.org ||
    geo.isp
  );
};

const buildCachedTargetMetadata = (website: Website): TargetMetadata => {
  let parsedHostname: string | undefined;
  try {
    parsedHostname = new URL(website.url).hostname;
  } catch {
    parsedHostname = undefined;
  }

  const geo: TargetMetadata["geo"] = {
    country: website.targetCountry,
    region: website.targetRegion,
    city: website.targetCity,
    latitude: website.targetLatitude,
    longitude: website.targetLongitude,
    asn: website.targetAsn,
    org: website.targetOrg,
    isp: website.targetIsp,
  };

  return {
    hostname: website.targetHostname ?? parsedHostname,
    ip: website.targetIp,
    ipsJson: website.targetIpsJson,
    ipFamily: website.targetIpFamily,
    geo: hasTargetGeo(geo) ? geo : undefined,
  };
};

const shouldRefreshTargetMetadata = (website: Website): boolean => {
  // Only do inline refresh for checks that have NEVER had metadata populated.
  // Routine refreshes are handled by the background refreshTargetMetadata
  // scheduled function (geo on a 30-day TTL behind a 7-day failure backoff,
  // DNS on its own 12-hour TTL). The IP reported for THIS probe doesn't depend
  // on any of that — see applyObservedIp.
  return typeof website.targetMetadataLastChecked !== "number";
};

const mergeTargetMetadata = (base: TargetMetadata, incoming: TargetMetadata): TargetMetadata => {
  const baseGeo = base.geo;
  const incomingGeo = incoming.geo;

  const mergedGeo: TargetMetadata["geo"] = {
    country: incomingGeo?.country ?? baseGeo?.country,
    region: incomingGeo?.region ?? baseGeo?.region,
    city: incomingGeo?.city ?? baseGeo?.city,
    latitude: incomingGeo?.latitude ?? baseGeo?.latitude,
    longitude: incomingGeo?.longitude ?? baseGeo?.longitude,
    asn: incomingGeo?.asn ?? baseGeo?.asn,
    org: incomingGeo?.org ?? baseGeo?.org,
    isp: incomingGeo?.isp ?? baseGeo?.isp,
  };

  return {
    hostname: incoming.hostname ?? base.hostname,
    ip: incoming.ip ?? base.ip,
    ipsJson: incoming.ipsJson ?? base.ipsJson,
    ipFamily: incoming.ipFamily ?? base.ipFamily,
    geo: hasTargetGeo(mergedGeo) ? mergedGeo : undefined,
  };
};

/**
 * The IP observed on the wire always beats the stored one. `targetIp` is
 * otherwise only re-resolved by the daily background refresher (30-day TTL,
 * and longer while geo enrichment is failing), so after a DNS change the
 * stored value can lag reality by weeks — and it is what alert emails render.
 * The probe's own DNS is 2-minute-cached, so this is both free and current.
 *
 * Geo fields are left alone: for round-robin / CDN hosts the observed IP
 * legitimately differs per probe, and blanking country/ISP on every such
 * probe would flap the UI. The background refresher re-pairs geo with the
 * current IP.
 */
const applyObservedIp = (
  meta: TargetMetadata,
  observedIp?: string,
  observedIpFamily?: number
): TargetMetadata => {
  if (!observedIp || observedIp === meta.ip) return meta;
  return { ...meta, ip: observedIp, ipFamily: observedIpFamily ?? meta.ipFamily };
};

// Lightweight monotonic counter for BigQuery history record IDs.
// Only needs to be unique within a single scheduler invocation batch.
// Combined with website.id + timestamp, this guarantees uniqueness.
let historyIdCounter = 0;
const nextHistoryId = () => (++historyIdCounter).toString(36);

// Phase 2 multi-region: shape we accept for peer fields. Mirrors
// PeerConfirmResult but is duplicated locally to avoid a circular-ish
// import (peer-confirm imports types, history record imports peer-confirm
// would close the loop).
export type CheckHistoryPeerExtras = {
  reachable: boolean;
  region: string | null;
  status: 'online' | 'offline' | null;
  responseTime: number | null;
  statusCode: number | null;
  checkedAt: number | null;
} | null;

// NEW: Helper to create record without inserting immediately
export const createCheckHistoryRecord = (website: Website, checkResult: {
  status: 'online' | 'offline' | 'degraded' | 'disabled';
  responseTime?: number;
  statusCode?: number;
  error?: string;
  timings?: {
    dnsMs?: number;
    connectMs?: number;
    tlsMs?: number;
    ttfbMs?: number;
    totalMs: number;
  };
  targetHostname?: string;
  targetIp?: string;
  targetIpsJson?: string;
  targetIpFamily?: number;
  targetCountry?: string;
  targetRegion?: string;
  targetCity?: string;
  targetLatitude?: number;
  targetLongitude?: number;
  targetAsn?: string;
  targetOrg?: string;
  targetIsp?: string;
  pingTtl?: number;
  pingPacketLoss?: number;
  cdnProvider?: string;
  edgePop?: string;
  edgeRayId?: string;
  edgeHeadersJson?: string;
  redirectLocation?: string;
  responseBodySample?: string;
}, maintenance?: boolean, extras?: {
  region?: string;
  peer?: CheckHistoryPeerExtras;
  // confirmed=false means the raw checkResult observed offline but the
  // confirmation streak (downConfirmationAttempts) hadn't completed, so the
  // check.status was held at the previous value and no alert fired. The row
  // exists only as audit (peer was consulted). Treat undefined as confirmed
  // (caller didn't think about it — applies to non-confirmation-gated paths
  // like maintenance, post-deploy baseline, retry, error fallback).
  confirmed?: boolean;
  // alert_sent=true when triggerAlert delivered ≥1 channel for this row.
  // Only meaningful on transition rows; undefined elsewhere.
  alertSent?: boolean;
}): BigQueryCheckHistory => {
  const now = Date.now();
  const peer = extras?.peer ?? null;

  return {
    id: `${website.id}_${now}_${nextHistoryId()}`,
    website_id: website.id,
    user_id: website.userId,
    timestamp: now,
    status: checkResult.status,
    response_time: checkResult.responseTime,
    status_code: checkResult.statusCode,
    error: checkResult.error,
    dns_ms: checkResult.timings?.dnsMs,
    connect_ms: checkResult.timings?.connectMs,
    tls_ms: checkResult.timings?.tlsMs,
    ttfb_ms: checkResult.timings?.ttfbMs,
    target_hostname: checkResult.targetHostname,
    target_ip: checkResult.targetIp,
    target_ips_json: checkResult.targetIpsJson,
    target_ip_family: checkResult.targetIpFamily,
    target_country: checkResult.targetCountry,
    target_region: checkResult.targetRegion,
    target_city: checkResult.targetCity,
    target_latitude: checkResult.targetLatitude,
    target_longitude: checkResult.targetLongitude,
    target_asn: checkResult.targetAsn,
    target_org: checkResult.targetOrg,
    target_isp: checkResult.targetIsp,
    ping_ttl: checkResult.pingTtl,
    ping_packet_loss: checkResult.pingPacketLoss,
    cdn_provider: checkResult.cdnProvider,
    edge_pop: checkResult.edgePop,
    edge_ray_id: checkResult.edgeRayId,
    edge_headers_json: checkResult.edgeHeadersJson,
    redirect_location: checkResult.redirectLocation,
    response_body_sample: checkResult.responseBodySample,
    dns_records_json: website.type === 'dns' ? checkResult.targetIpsJson : undefined,
    region: extras?.region,
    // Peer columns: present when this probe consulted the peer. The
    // canonical "peer was consulted" check is `peer_checked_at IS NOT NULL`.
    peer_region: peer?.region ?? undefined,
    peer_status: peer?.status ?? undefined,
    peer_response_time: peer?.responseTime ?? undefined,
    peer_status_code: peer?.statusCode ?? undefined,
    peer_checked_at: peer?.checkedAt ?? undefined,
    peer_reachable: peer ? peer.reachable : undefined,
    confirmed: extras?.confirmed,
    alert_sent: extras?.alertSent,
    ...(maintenance ? { maintenance: true } : {}),
  };
};

/**
 * Turns an online result offline when it came slower than the check allows.
 * Every place that judges a probe applies it: the schedule, "check now" and the
 * runner that answers a peer.
 */
export const applyResponseTimeLimit = (
  check: { responseTimeLimit?: unknown },
  result: { status: string; responseTime: number; detailedStatus?: string; error?: string },
): boolean => {
  const limitMs = check.responseTimeLimit;
  if (result.status !== 'online' || typeof limitMs !== 'number' || limitMs <= 0 || !(result.responseTime > limitMs)) return false;
  result.status = 'offline';
  result.detailedStatus = 'DOWN';
  result.error = `Response time ${result.responseTime}ms exceeded limit of ${limitMs}ms`;
  return true;
};

// Store a check history record in BigQuery (caller controls frequency)
export const storeCheckHistory = async (website: Website, checkResult: {
  status: 'online' | 'offline' | 'degraded';
  responseTime: number;
  statusCode: number;
  error?: string;
  detailedStatus?: 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DEGRADED' | 'DOWN';
  timings?: {
    dnsMs?: number;
    connectMs?: number;
    tlsMs?: number;
    ttfbMs?: number;
    totalMs: number;
  };
  targetHostname?: string;
  targetIp?: string;
  targetIpsJson?: string;
  targetIpFamily?: number;
  targetCountry?: string;
  targetRegion?: string;
  targetCity?: string;
  targetLatitude?: number;
  targetLongitude?: number;
  targetAsn?: string;
  targetOrg?: string;
  targetIsp?: string;
  cdnProvider?: string;
  edgePop?: string;
  edgeRayId?: string;
  edgeHeadersJson?: string;
  responseBodySample?: string;
}, maintenance?: boolean, opts?: Parameters<typeof createCheckHistoryRecord>[3]) => {
  try {
    // Use helper to create record (DRY principle)
    const record = createCheckHistoryRecord(website, checkResult, maintenance, opts);
    // Enqueue to BigQuery buffer - retries happen during flush, not here
    await insertCheckHistory(record);
  } catch (error) {
    // Log but don't throw - history storage failure shouldn't break checks
    // BigQuery buffer will retry on flush, but enqueue errors are rare programming errors
    logger.error(`Failed to enqueue check history for website ${website.id}`, {
      websiteId: website.id,
      error: error instanceof Error ? error.message : String(error),
      code: (error as { code?: number | string })?.code
    });
  }
};

// Function to categorize status codes
export function categorizeStatusCode(statusCode: number): 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DOWN' {
  if (statusCode >= 200 && statusCode < 300) return 'UP';
  if (statusCode >= 300 && statusCode < 400) return 'REDIRECT';
  if (statusCode === 401 || statusCode === 403) return 'UP';
  if (statusCode >= 400 && statusCode < 600) return 'DOWN';
  return 'DOWN';
}

/**
 * Execute DNS record queries for a DNS monitoring check.
 * Queries each configured record type, normalizes results, and returns them.
 * Does NOT compare against baseline — that happens in the scheduler/processOneCheck.
 */
export async function checkDnsEndpoint(website: Website): Promise<SocketCheckResult> {
  const domain = website.url;
  const recordTypes = website.dnsMonitoring?.recordTypes ?? ['A'];
  const timeoutMs = CONFIG.DNS_QUERY_TIMEOUT_MS;
  const resolver = new dns.Resolver();
  resolver.setServers(['8.8.8.8', '1.1.1.1']); // Use public DNS for consistency

  const overallStart = Date.now();
  const results: Record<string, { values: string[]; responseTimeMs: number; timedOut?: boolean }> = {};
  let hardFailure = false;
  let softFailure = false;
  let failureError: string | undefined;

  const queryPromises = (recordTypes as DnsRecordType[]).map(async (rt) => {
    const queryStart = Date.now();
    try {
      const values = await awaitWithTimeout(resolveDnsRecord(resolver, domain, rt), timeoutMs);
      if (values === undefined) {
        // Timeout: values are unknown, NOT empty. Caller must skip drift comparison
        // for this record type. Do not conflate with ENODATA.
        return { rt, values: [], responseTimeMs: timeoutMs, failure: false, timedOut: true, error: undefined };
      }
      const normalized = normalizeDnsValues(rt, values);
      return { rt, values: normalized, responseTimeMs: Date.now() - queryStart, failure: false, timedOut: false, error: undefined };
    } catch (err) {
      const elapsed = Date.now() - queryStart;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes('ENODATA') || errMsg.includes('ENOENT')) {
        // No data for this record type — normal for subdomains (e.g. no SOA, no MX)
        return { rt, values: [], responseTimeMs: elapsed, failure: false, timedOut: false, error: undefined };
      } else if (errMsg.includes('ENOTFOUND')) {
        // Domain itself does not exist — this IS a real failure
        return { rt, values: [], responseTimeMs: elapsed, failure: 'hard', timedOut: false, error: `Domain not found (NXDOMAIN): ${domain}` };
      } else {
        // SERVFAIL, REFUSED, etc. — DNS issue, not domain issue
        return { rt, values: [], responseTimeMs: elapsed, failure: 'soft', timedOut: false, error: `DNS query failed for ${rt}: ${errMsg}` };
      }
    }
  });

  const settled = await Promise.all(queryPromises);

  for (const res of settled) {
    results[res.rt] = {
      values: res.values,
      responseTimeMs: res.responseTimeMs,
      ...(res.timedOut ? { timedOut: true } : {}),
    };
    if (res.failure === 'hard') {
      hardFailure = true;
      failureError = res.error;
    } else if (res.failure === 'soft') {
      softFailure = true;
      failureError = res.error;
    }
  }

  const totalMs = Date.now() - overallStart;
  const status = hardFailure ? 'offline' : softFailure ? 'degraded' : 'online';

  return {
    status,
    responseTime: totalMs,
    statusCode: status === 'online' ? 200 : 0,
    error: failureError,
    detailedStatus: status === 'online' ? 'UP' : status === 'degraded' ? 'DEGRADED' : 'DOWN',
    timings: { totalMs, dnsMs: totalMs },
    // Stash DNS results in targetIpsJson for the scheduler to read
    targetIpsJson: JSON.stringify(results),
  };
}

/**
 * Resolve a single DNS record type using the Node dns/promises API.
 */
async function resolveDnsRecord(
  resolver: dns.Resolver,
  domain: string,
  recordType: DnsRecordType,
): Promise<unknown[]> {
  switch (recordType) {
    case 'A':
      return resolver.resolve4(domain);
    case 'AAAA':
      return resolver.resolve6(domain);
    case 'CNAME':
      return resolver.resolveCname(domain);
    case 'MX':
      return resolver.resolveMx(domain);
    case 'TXT':
      return resolver.resolveTxt(domain);
    case 'NS':
      return resolver.resolveNs(domain);
    case 'SOA': {
      const soa = await resolver.resolveSoa(domain);
      return [soa]; // Wrap in array for consistent handling
    }
    default:
      return [];
  }
}

// Unified function to check both websites and REST endpoints with advanced validation
export async function checkRestEndpoint(
  website: Website,
  options?: { disableRange?: boolean }
): Promise<{
  status: 'online' | 'offline';
  responseTime: number;
  statusCode: number;
  error?: string;
  responseBody?: string;
  timings?: CheckTimings;
  usedMethod?: string;
  usedRange?: boolean;
  sslCertificate?: {
    valid: boolean;
    issuer?: string;
    subject?: string;
    validFrom?: number;
    validTo?: number;
    daysUntilExpiry?: number;
    error?: string;
  };
  detailedStatus?: 'UP' | 'REDIRECT' | 'REACHABLE_WITH_ERROR' | 'DOWN';
  // Best-effort target metadata (DNS + GeoIP + CDN edge hints)
  targetHostname?: string;
  targetIp?: string;
  targetIpsJson?: string;
  targetIpFamily?: number;
  targetCountry?: string;
  targetRegion?: string;
  targetCity?: string;
  targetLatitude?: number;
  targetLongitude?: number;
  targetAsn?: string;
  targetOrg?: string;
  targetIsp?: string;
  targetMetadataLastChecked?: number;
  cdnProvider?: string;
  edgePop?: string;
  edgeRayId?: string;
  edgeHeadersJson?: string;
  securityMetadataLastChecked?: number;
  redirectLocation?: string;
  redirectChain?: string[];
  responseBodySample?: string;
  // The target is known to drop our probes and this one never connected.
  // Not evidence of downtime: callers must not flip status or alert on it.
  probeBlocked?: boolean;
  // Set when the text or JSON rules did not pass, see unsettled-rule-policy.ts.
  ruleCheck?: RuleCheck;
}> {
  // Initialize with empty values to ensure safety
  let securityChecks: {
    sslCertificate?: {
      valid: boolean;
      issuer?: string;
      subject?: string;
      validFrom?: number;
      validTo?: number;
      daysUntilExpiry?: number;
      error?: string;
      observationFailed?: boolean;
    };
  } = {};

  const now = Date.now();
  let securityMetadataLastChecked: number | undefined;

  // OPTIMIZATION (Step 5): For HTTPS URLs with stale SSL cache, we capture the certificate
  // from the HTTP request's TLS socket instead of opening a separate TLS connection.
  // This eliminates one full TLS handshake (DNS + TCP + TLS) per SSL refresh cycle.
  // For non-HTTPS URLs, we still run the separate check (it returns immediately for HTTP).
  // A doc with a missing or non-string url fails this one check with a clear
  // error (the runner backs it off); it must not surface as a TypeError.
  if (typeof website.url !== 'string' || !website.url) {
    throw new Error(`Check ${website.id} has no usable url`);
  }
  const isHttpsUrl = website.url.toLowerCase().startsWith('https://');
  const securityTtlMs = CONFIG.getSslRefreshIntervalMs(website.sslCertificate);
  const sslFresh = Boolean(website.sslCertificate?.lastChecked && (now - website.sslCertificate.lastChecked < securityTtlMs));

  try {
    if (sslFresh) {
      securityChecks = {
        sslCertificate: website.sslCertificate
      };
    } else if (!isHttpsUrl) {
      // Non-HTTPS URL: run separate SSL check (returns immediately for non-HTTPS URLs)
      const SECURITY_CHECK_TIMEOUT_MS = 15000; // 15s total
      try {
        securityChecks = await Promise.race([
          checkSecurityAndExpiry(website.url),
          new Promise<typeof securityChecks>((_, reject) =>
            setTimeout(() => reject(new Error('Security check timeout')), SECURITY_CHECK_TIMEOUT_MS)
          )
        ]);
        if (securityChecks.sslCertificate?.observationFailed) {
          // The probe never saw a certificate (transport failure) — drop the
          // result so it can't overwrite stored cert state downstream.
          securityChecks = {};
        } else {
          securityMetadataLastChecked = now;
        }
      } catch (timeoutError) {
        if (timeoutError instanceof Error && timeoutError.message === 'Security check timeout') {
          logger.warn(`Security check timed out after ${SECURITY_CHECK_TIMEOUT_MS}ms for ${website.url}`, {
            websiteId: website.id,
            url: website.url,
            error: 'Security check timeout',
            code: 'TIMEOUT'
          });
        } else {
          throw timeoutError; // Re-throw other errors to be caught by outer catch
        }
      }
    }
    // For HTTPS URLs with stale SSL: cert will be extracted from the HTTP socket below.
  } catch (error) {
    // Log error but continue with HTTP check
    // We don't want a failure in RDAP/SSL lookup to prevent the basic uptime check
    logger.warn(`Security check failed for ${website.url}`, {
      websiteId: website.id,
      url: website.url,
      error: error instanceof Error ? error.message : String(error),
      code: (error as { code?: number | string })?.code,
    });
  }

  // Kick off best-effort DNS + GeoIP (don’t include this in responseTime; also lets timeouts still report target info).
  const cachedTargetMeta = buildCachedTargetMetadata(website);
  const refreshTargetMeta = shouldRefreshTargetMetadata(website);
  const targetMetaPromise = refreshTargetMeta
    ? buildTargetMetadataBestEffort(website.url)
    : Promise.resolve(cachedTargetMeta);

  const startTime = Date.now();
  const totalTimeoutMs = CONFIG.getCheckTimeout(website);

  // Declared out here so the error path below can report the IP too — a
  // connect failure is exactly when knowing which IP we hit matters most.
  let observedIp: string | undefined;
  let observedIpFamily: number | undefined;
  // The address of the request in flight. Unlike observedIp it follows every
  // hop, so a failure is attributed to the host that actually failed.
  let lastRequestIp: string | undefined;

  try {
    // Determine default values based on website type
    // Default to 'website' type if not specified (for backward compatibility)
    const websiteType = website.type || 'website';
    const defaultMethod = getDefaultHttpMethod();
    const defaultStatusCodes = getDefaultExpectedStatusCodes(websiteType);
    
    // Prepare request options
    const ownHeaders: Record<string, string> = {
      'User-Agent': CONFIG.USER_AGENT,
      'Accept': '*/*',
      'Accept-Encoding': 'identity',
    };
    const cacheHeaders: Record<string, string> = website.cacheControlNoCache === true
      ? { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' }
      : {};
    // With the customer's own headers until a redirect leaves their site.
    let requestHeaders: Record<string, string> = {
      ...ownHeaders,
      ...sanitizeProbeHeaders(website.requestHeaders),
      ...cacheHeaders,
    };

    // A check doc can hold any value here: anything that is not a known
    // method falls back to the default instead of failing the probe.
    const rawMethod = typeof website.httpMethod === 'string' ? website.httpMethod.trim().toUpperCase() : '';
    const requestedMethod = PROBE_HTTP_METHODS.has(rawMethod) ? rawMethod : defaultMethod.toString().toUpperCase();
    const hasBody =
      ['POST', 'PUT', 'PATCH'].includes(requestedMethod) && Boolean(website.requestBody);
    const requestBody = hasBody ? website.requestBody : undefined;
    if (hasBody) {
      requestHeaders['Content-Type'] = 'application/json';
    }

    const disableRange = options?.disableRange === true;
    const shouldReadBody = Boolean(website.responseValidation);
    const maxBodyBytes = bodyReadLimit(website.responseValidation);
    const isBodySettled = earlyOutcomeTest(website.responseValidation);
    const shouldUseRange =
      !disableRange && requestedMethod === "GET" && !website.responseValidation;
    if (!shouldUseRange) {
      delete requestHeaders.Range;
      delete requestHeaders.range;
    }

    const httpsFallbackUrl = getHttpsFallbackUrl(website.url);
    let requestUrl = website.url;

    // Step 11: No redirect following. A 3xx response means the server is reachable (online).
    // Surfacing the redirect status + Location header is more informative than silently following.
    const runRequest = async (
      url: string,
      useRange: boolean,
      readBody: boolean,
      method: string,
      body?: string,
      timeoutMs: number = totalTimeoutMs,
      headers: Record<string, string> = requestHeaders
    ) => {
      lastRequestIp = undefined;
      return performHttpRequest({
        url,
        method,
        headers,
        body,
        useRange,
        readBody,
        maxBodyBytes,
        isBodySettled,
        totalTimeoutMs: timeoutMs,
        ignoreSslErrors: website.ignoreSslErrors === true,
        // First observation only. Later hops (redirect chain, https fallback)
        // can point at a different host, and targetIp/targetHostname must stay
        // describing the URL the user actually monitors.
        onResolved: (ip, family) => {
          lastRequestIp = ip;
          if (observedIp !== undefined) return;
          observedIp = ip;
          observedIpFamily = family;
        },
      });
    };

    let httpResult: HttpRequestResult;
    try {
      httpResult = await runRequest(requestUrl, shouldUseRange, shouldReadBody, requestedMethod, requestBody);
    } catch (error) {
      if (httpsFallbackUrl && shouldFallbackToHttps(error)) {
        logger.debug(`HTTP request failed; retrying with HTTPS for ${website.url}`, {
          websiteId: website.id,
          url: website.url,
          httpsUrl: httpsFallbackUrl,
          error: error instanceof Error ? error.message : String(error),
        });
        requestUrl = httpsFallbackUrl;
        httpResult = await runRequest(requestUrl, shouldUseRange, shouldReadBody, requestedMethod, requestBody);
      } else {
        throw error;
      }
    }

    // Which status codes count as UP. Needed before the retries below so the
    // WAF body read only happens for a code that would otherwise pass.
    const hasCustomExpectedCodes = !!website.expectedStatusCodes?.length;
    const expectedCodes = hasCustomExpectedCodes
      ? website.expectedStatusCodes!
      : defaultStatusCodes;
    // A 403/503 that would count as UP but carries an edge fingerprint may be a
    // WAF block page standing in for the origin. We need the body to tell, and a
    // plain website check never reads one (Range GET, socket destroyed).
    const needsWafBodyRead = (result: HttpRequestResult): boolean =>
      !result.bodyRead &&
      expectedCodes.includes(result.statusCode) &&
      mayBeWafResponse(result.statusCode, result.headers);

    if (shouldUseRange && shouldRetryRange(httpResult.statusCode)) {
      logger.debug(`Range GET rejected (${httpResult.statusCode}); retrying without Range for ${requestUrl}`, {
        websiteId: website.id,
        url: requestUrl,
        statusCode: httpResult.statusCode,
        originalUrl: website.url,
      });
      // A 403 always lands here, so piggyback the WAF body read on the retry
      // we already pay for instead of adding a third connection later.
      httpResult = await runRequest(
        requestUrl,
        false,
        shouldReadBody || needsWafBodyRead(httpResult),
        requestedMethod,
        requestBody
      );
    }

    if (requestedMethod === "GET" && shouldFallbackToHead(httpResult.statusCode)) {
      logger.debug(`GET returned ${httpResult.statusCode}; retrying with HEAD for ${requestUrl}`, {
        websiteId: website.id,
        url: requestUrl,
        statusCode: httpResult.statusCode,
        originalUrl: website.url,
      });
      httpResult = await runRequest(requestUrl, false, false, "HEAD");
    }

    // OPTIMIZATION (Step 5): Extract SSL cert from HTTP socket for HTTPS URLs with stale cache.
    // This avoids opening a separate TLS connection just to read the certificate.
    // Before any redirect is followed: the certificate of the check is that of
    // its own host, not of the site it ends up at.
    if (!sslFresh && isHttpsUrl && CONFIG.ENABLE_SECURITY_LOOKUPS && !securityChecks.sslCertificate && httpResult.peerCertificate) {
      const urlHostname = new URL(website.url).hostname;
      const processed = processPeerCertificate(httpResult.peerCertificate, urlHostname);
      if (processed) {
        securityChecks = { sslCertificate: processed };
        securityMetadataLastChecked = now;
      }
    }

    // Step 11b: Follow redirect chain when maxRedirects > 0.
    // Uses a wall-clock deadline so the total time for all hops is bounded.
    const maxRedirects = website.maxRedirects ?? 0;
    const redirectChain: string[] = [];
    if (maxRedirects > 0) {
      const redirectDeadline = Date.now() + totalTimeoutMs;
      let hops = 0;
      let currentResult = httpResult;
      while (hops < maxRedirects && currentResult.statusCode >= 300 && currentResult.statusCode < 400) {
        const location = currentResult.headers.get("location");
        if (!location) break; // No Location header — stop following
        // Resolve relative redirects against the current URL
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentResult.url).href;
        } catch {
          break; // Malformed URL — stop following
        }
        // SSRF guard: only follow http/https, and never into a private or
        // local address. A blocked hop is not followed: the check is judged on
        // the redirect response itself, as if redirects stopped there.
        const parsed = new URL(nextUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') break;
        if (parsed.hostname.toLowerCase() === 'localhost') break;
        try {
          assertPublicHost(parsed.hostname);
        } catch {
          break;
        }
        // Check wall-clock deadline before making another request
        const remaining = redirectDeadline - Date.now();
        if (remaining <= 0) break;
        // The customer's headers can hold a login. They never go to another
        // site, and do not come back when a later hop returns. The request body
        // is not sent on any hop.
        const hopHeaders = keepsCustomHeaders(currentResult.url, nextUrl)
          ? requestHeaders
          : { ...ownHeaders, ...cacheHeaders };
        let hopResult: HttpRequestResult;
        try {
          hopResult = await runRequest(nextUrl, false, shouldReadBody, "GET", undefined, totalTimeoutMs, hopHeaders);
        } catch (hopError) {
          // The hop's hostname resolved to a private or local address.
          if (isBlockedAddressError(hopError)) break;
          throw hopError;
        }
        // Also for the later hops and the block page request below.
        requestHeaders = hopHeaders;
        redirectChain.push(nextUrl);
        hops++;
        currentResult = hopResult;
      }
      if (redirectChain.length > 0) {
        httpResult = currentResult;
        logger.debug(`Followed ${redirectChain.length} redirect(s) for ${website.url}`, {
          websiteId: website.id,
          chain: redirectChain,
          finalStatus: httpResult.statusCode,
        });
      }
    }

    // Step 11c: Edge firewall block detection. 401/403 count as UP by default so
    // auth walls read as reachable, but a WAF refusing to forward the probe means
    // we never saw the origin and must not report UP. Challenges are settled by
    // headers alone. The block page needs the body; the Range retry above usually
    // supplied it, but the paths that skip that retry (recheck with Range disabled,
    // non-GET checks, redirect-chain final hop) fall back to one short, isolated
    // re-request here. It is diagnostic only: if it fails or answers differently,
    // the response we already hold stands and no block is inferred.
    if (needsWafBodyRead(httpResult)) {
      const remainingMs = startTime + totalTimeoutMs - Date.now();
      const probeTimeoutMs = Math.min(CONFIG.WAF_PROBE_TIMEOUT_MS, remainingMs);
      if (probeTimeoutMs >= CONFIG.WAF_PROBE_MIN_BUDGET_MS) {
        // HEAD cannot carry a body; everything else replays the check's own request.
        const probeMethod = httpResult.usedMethod === "HEAD" ? "GET" : httpResult.usedMethod;
        const probeBody = probeMethod === requestedMethod ? requestBody : undefined;
        try {
          const probe = await runRequest(httpResult.url, false, true, probeMethod, probeBody, probeTimeoutMs);
          if (probe.statusCode === httpResult.statusCode) {
            httpResult = probe;
          }
        } catch (probeError) {
          logger.debug(`WAF body probe failed for ${website.url}; keeping the original response`, {
            websiteId: website.id,
            url: httpResult.url,
            statusCode: httpResult.statusCode,
            error: probeError instanceof Error ? probeError.message : String(probeError),
          });
        }
      }
    }
    const wafBlock = detectWafBlock(httpResult.statusCode, httpResult.headers, httpResult.bodySnippet);

    const sslCertificate = securityChecks.sslCertificate;

    const responseTime = httpResult.timings.totalMs;
    const targetMetaRaw = await targetMetaPromise;
    const targetMeta = applyObservedIp(
      mergeTargetMetadata(cachedTargetMeta, targetMetaRaw),
      observedIp,
      observedIpFamily
    );
    const edge = extractEdgeHints(httpResult.headers);
    
    // The part that may leave this function: results are stored in BigQuery and
    // sent between servers. The rules below see all that was read.
    const responseBody = httpResult.bodySnippet;
    
    // Check if status code is in expected range
    const statusCodeValid = expectedCodes.includes(httpResult.statusCode);
    
    // Validate response body if specified.
    let bodyValidationPassed = true;
    let bodyValidationReason: string | undefined;
    let ruleCheck: RuleCheck | undefined;
    const noBodyReason = hasBodyRules(website.responseValidation)
      ? whyNoBodyPossible(httpResult.usedMethod, httpResult.statusCode)
      : null;
    if (noBodyReason) {
      // Not checked, so no reason to call the site down. The next probe ends the same way.
      ruleCheck = "unsettled_limit";
      bodyValidationReason = noBodyReason;
    } else if (httpResult.bodyRead && website.responseValidation) {
      // An empty body that really arrived is judged like any other.
      const result = evaluateResponseValidation(
        httpResult.body ?? "",
        website.responseValidation,
        httpResult.bodyCut
      );
      // We stopped reading and nothing is decided: no reason to call the site down.
      bodyValidationPassed = result.passed || result.inconclusive === true;
      if (result.inconclusive) ruleCheck = httpResult.bodyCut?.why === "slow" ? "unsettled_slow" : "unsettled_limit";
      bodyValidationReason = result.reason;
    }
    
    // Log validation results for debugging
    if (!statusCodeValid || !bodyValidationPassed) {
      logger.debug(`Validation failed for ${website.url}: statusCodeValid=${statusCodeValid}, bodyValidationPassed=${bodyValidationPassed}`);
    }
    
    // Determine status based on status code categorization.
    // Always compute the raw categorization for redirect detection,
    // then optionally override to UP for custom expected status codes.
    const rawDetailedStatus = categorizeStatusCode(httpResult.statusCode);
    // A WAF block page is DOWN whatever the expected codes say: the origin was never reached.
    const detailedStatus = wafBlock
      ? 'DOWN' as const
      : (hasCustomExpectedCodes && statusCodeValid)
        ? 'UP' as const
        : rawDetailedStatus;
    // Step 11: Capture redirect Location header for UI display
    // Use rawDetailedStatus so we capture Location even when detailedStatus is overridden to UP
    const redirectLocation = rawDetailedStatus === 'REDIRECT'
      ? httpResult.headers.get("location") || undefined
      : undefined;

    // Redirect validation (for redirect check type)
    let redirectValidationPassed = true;
    let redirectValidationError = '';

    if (website.type === 'redirect') {
      const validation = website.redirectValidation;

      if (redirectChain.length > 0) {
        // We followed the redirect chain — validate the final destination URL
        const finalUrl = redirectChain[redirectChain.length - 1];
        if (validation?.expectedTarget) {
          if (validation.matchMode === 'exact') {
            redirectValidationPassed = finalUrl === validation.expectedTarget;
          } else {
            redirectValidationPassed = finalUrl.toLowerCase()
              .includes(validation.expectedTarget.toLowerCase());
          }
          if (!redirectValidationPassed) {
            redirectValidationError = `Redirect chain ended at ${finalUrl}, expected ${validation.expectedTarget}`;
          }
        }
        // If the chain ended but the final response is still a redirect (hit maxRedirects limit),
        // and there's still a Location header, flag it
        if (redirectValidationPassed && rawDetailedStatus === 'REDIRECT') {
          const remainingLocation = httpResult.headers.get("location");
          if (remainingLocation) {
            redirectValidationPassed = false;
            redirectValidationError = `Redirect chain hit limit of ${maxRedirects} hops; next redirect would go to ${remainingLocation}`;
          }
        }
      } else {
        // Original behaviour: no redirect following
        const actualTarget = redirectLocation;

        // Use rawDetailedStatus for redirect validation so custom expectedStatusCodes
        // don't interfere with redirect type checks
        if (rawDetailedStatus !== 'REDIRECT') {
          redirectValidationPassed = false;
          redirectValidationError = `Expected redirect but got HTTP ${httpResult.statusCode}`;
        } else if (!actualTarget) {
          redirectValidationPassed = false;
          redirectValidationError = 'Redirect response missing Location header';
        } else if (validation?.expectedTarget) {
          if (validation.matchMode === 'exact') {
            redirectValidationPassed = actualTarget === validation.expectedTarget;
          } else {
            // Default: contains (case-insensitive)
            redirectValidationPassed = actualTarget.toLowerCase()
              .includes(validation.expectedTarget.toLowerCase());
          }
          if (!redirectValidationPassed) {
            redirectValidationError = `Redirect target mismatch: got ${actualTarget}, expected ${validation.expectedTarget}`;
          }
        }
      }
    }

    // For backward compatibility, map to online/offline. detailedStatus already
    // folds in custom expected codes (a matching code is UP even when
    // categorizeStatusCode says otherwise, e.g. an expected 404) and the WAF
    // override (DOWN), so it is the single source of truth here.
    const isOnline =
      (detailedStatus === 'UP' || detailedStatus === 'REDIRECT') &&
      statusCodeValid && bodyValidationPassed && redirectValidationPassed;

    // Provide a useful, stable error string for non-UP HTTP responses or validation failures.
    // This helps users understand issues like 502/504 even when we apply transient suppression higher up.
    let error: string | undefined;
    if (wafBlock) {
      // Name the user agent that was actually sent: a user-supplied header wins
      // over the default whatever its key casing, as it does in Node's request.
      const sentUserAgent = Object.entries(requestHeaders).reduce(
        (ua, [key, value]) => (key.toLowerCase() === 'user-agent' ? value : ua),
        CONFIG.USER_AGENT
      );
      error = describeWafBlock(wafBlock, httpResult.statusCode, sentUserAgent);
      // Keep the redirect diagnostics a redirect check exists to surface.
      if (!redirectValidationPassed && redirectValidationError) {
        error = `${error} ${redirectValidationError}.`;
      }
    } else if (!redirectValidationPassed) {
      error = redirectValidationError;
    } else if (detailedStatus === 'DOWN' && !statusCodeValid) {
      error = `HTTP ${httpResult.statusCode}${httpResult.statusMessage ? `: ${httpResult.statusMessage}` : ''}`;
    } else if (!statusCodeValid) {
      error = `Unexpected status code: ${httpResult.statusCode}`;
    } else if (!bodyValidationPassed) {
      error = bodyValidationReason ?? 'Response validation failed: expected text not found in response';
      ruleCheck = "failed";
    } else if (isOnline && ruleCheck) {
      // A note for the log entry of an online check. checks.ts stores lastError
      // only for an offline one, so this never reaches an alert or the check itself.
      error = bodyValidationReason;
    }

    return {
      status: isOnline ? 'online' : 'offline',
      responseTime,
      statusCode: httpResult.statusCode,
      error,
      responseBody,
      timings: httpResult.timings,
      usedMethod: httpResult.usedMethod,
      usedRange: httpResult.usedRange,
      sslCertificate,
      detailedStatus,
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
      securityMetadataLastChecked,
      cdnProvider: edge.cdnProvider,
      edgePop: edge.edgePop,
      edgeRayId: edge.edgeRayId,
      edgeHeadersJson: edge.headersJson,
      redirectLocation,
      ...(ruleCheck && isOnline === (ruleCheck !== "failed") ? { ruleCheck } : {}),
      ...(redirectChain.length > 0 ? { redirectChain } : {}),
      // Persist what the checker saw, but only when content validation failed —
      // successful bodies would bloat history for no diagnostic value.
      ...(!bodyValidationPassed && responseBody ? { responseBodySample: responseBody } : {}),
    };

  } catch (error) {
    const responseTime = Date.now() - startTime;

    const targetMetaRaw = await awaitWithTimeout(targetMetaPromise, 250);
    const targetMeta = applyObservedIp(
      targetMetaRaw ? mergeTargetMetadata(cachedTargetMeta, targetMetaRaw) : cachedTargetMeta,
      observedIp,
      observedIpFamily
    );

    // Distinguish between timeout errors and connection errors
    const timeoutStage = error instanceof Error ? (error as Error & { stage?: string }).stage : undefined;
    const isTimeout = Boolean(timeoutStage) || (error instanceof Error && error.name === 'AbortError');
    const errorMessage = isTimeout
      ? (error instanceof Error ? error.message : `Request timed out after ${totalTimeoutMs}ms`)
      : (error instanceof Error ? error.message : 'Unknown error');
    
    // For timeouts, use statusCode -1 to distinguish from connection errors (statusCode 0)
    // Timeouts are less definitive - the site might be slow but still responding
    // Connection errors (statusCode 0) indicate the site is likely down
    const timeoutStatusCode = isTimeout ? -1 : 0;

    // Timeouts are treated as DOWN per uptime rules
    const timeoutDetailedStatus = 'DOWN';

    // A connect that never completes against a host known to drop our probes
    // says nothing about the site. Flag it so the scheduler ignores it.
    const blocker = probeBlockerFor(lastRequestIp);
    const probeBlocked = Boolean(blocker) && isConnectStageFailure(
      timeoutStage,
      (error as NodeJS.ErrnoException | undefined)?.code
    );

    return {
      status: 'offline',
      responseTime,
      statusCode: timeoutStatusCode,
      error: probeBlocked && blocker ? describeProbeBlock(blocker, errorMessage) : errorMessage,
      ...(probeBlocked ? { probeBlocked: true } : {}),
      // Include timing data even for errors - totalMs is the only meaningful value here
      timings: { totalMs: responseTime },
      sslCertificate: securityChecks.sslCertificate,
      detailedStatus: timeoutDetailedStatus,
      targetHostname: targetMeta?.hostname,
      targetIp: targetMeta?.ip,
      targetIpsJson: targetMeta?.ipsJson,
      targetIpFamily: targetMeta?.ipFamily,
      targetCountry: targetMeta?.geo?.country,
      targetRegion: targetMeta?.geo?.region,
      targetCity: targetMeta?.geo?.city,
      targetLatitude: targetMeta?.geo?.latitude,
      targetLongitude: targetMeta?.geo?.longitude,
      targetAsn: targetMeta?.geo?.asn,
      targetOrg: targetMeta?.geo?.org,
      targetIsp: targetMeta?.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
      securityMetadataLastChecked,
    };
  }
}

export async function checkTcpEndpoint(website: Website): Promise<SocketCheckResult> {
  const now = Date.now();
  const cachedTargetMeta = buildCachedTargetMetadata(website);
  const refreshTargetMeta = shouldRefreshTargetMetadata(website);
  const targetMetaPromise = refreshTargetMeta
    ? buildTargetMetadataBestEffort(website.url)
    : Promise.resolve(cachedTargetMeta);
  const startTime = Date.now();

  // See applyObservedIp — the IP we actually dialed beats the stored one.
  let observedIp: string | undefined;
  let observedIpFamily: number | undefined;

  try {
    const { hostname, port } = parseSocketTarget(website.url, "tcp:");
    assertPublicHost(hostname);
    const connectStart = Date.now();
    const timeoutMs = CONFIG.getCheckTimeout(website);

    const socketResult = await new Promise<SocketCheckResult>((resolve) => {
      let settled = false;
      const socket = net.createConnection({ host: hostname, port, lookup: guardedSystemLookupOption });

      socket.once("lookup", (err, address, family) => {
        if (err || !address) return;
        observedIp = address;
        observedIpFamily = typeof family === "number" ? family : (net.isIP(address) || 4);
      });

      const finalize = (result: SocketCheckResult) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(result);
      };

      const timeout = setTimeout(() => {
        finalize({
          status: 'offline',
          responseTime: Date.now() - startTime,
          statusCode: -1,
          error: `TCP connect timed out after ${timeoutMs}ms`,
          detailedStatus: 'DOWN',
          timings: {
            connectMs: Date.now() - connectStart,
            totalMs: Date.now() - startTime,
          },
        });
      }, timeoutMs);

      socket.once("connect", () => {
        clearTimeout(timeout);
        const blockedPeer = blockedPeerError(hostname, socket.remoteAddress);
        if (blockedPeer) {
          finalize({
            status: 'offline',
            responseTime: Date.now() - startTime,
            statusCode: 0,
            error: blockedPeer.message,
            detailedStatus: 'DOWN',
            timings: { totalMs: Date.now() - startTime },
          });
          return;
        }
        socket.end();
        finalize({
          status: 'online',
          responseTime: Date.now() - startTime,
          statusCode: 0,
          detailedStatus: 'UP',
          timings: {
            connectMs: Date.now() - connectStart,
            totalMs: Date.now() - startTime,
          },
        });
      });

      socket.once("error", (error) => {
        clearTimeout(timeout);
        finalize({
          status: 'offline',
          responseTime: Date.now() - startTime,
          statusCode: 0,
          error: error instanceof Error ? error.message : String(error),
          detailedStatus: 'DOWN',
          timings: {
            connectMs: Date.now() - connectStart,
            totalMs: Date.now() - startTime,
          },
        });
      });
    });

    const targetMetaRaw = await targetMetaPromise;
    const targetMeta = applyObservedIp(
      mergeTargetMetadata(cachedTargetMeta, targetMetaRaw),
      observedIp,
      observedIpFamily
    );
    return {
      ...socketResult,
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  } catch (error) {
    const responseTime = Date.now() - startTime;
    const targetMetaRaw = await awaitWithTimeout(targetMetaPromise, 250);
    const targetMeta = applyObservedIp(
      targetMetaRaw ? mergeTargetMetadata(cachedTargetMeta, targetMetaRaw) : cachedTargetMeta,
      observedIp,
      observedIpFamily
    );
    return {
      status: 'offline',
      responseTime,
      statusCode: 0,
      error: error instanceof Error ? error.message : 'Unknown error',
      detailedStatus: 'DOWN',
      timings: { totalMs: responseTime },
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  }
}

/**
 * Lightweight TCP-only check for the alternating light-check optimization (Step 9).
 * Connects to the target's port without TLS or HTTP — just verifies the port is open.
 * Returns only online/offline + connect time. No metadata, no SSL, no geo.
 */
export async function checkTcpQuick(
  url: string
): Promise<{ status: 'online' | 'offline'; responseTime: number }> {
  const parsed = new URL(url);
  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:' ? 443 : 80;
  const hostname = parsed.hostname;
  const timeout = CONFIG.TCP_LIGHT_CHECK_TIMEOUT_MS;
  const startTime = Date.now();

  try {
    assertPublicHost(hostname);
  } catch {
    return { status: 'offline', responseTime: 0 };
  }

  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: hostname, port, lookup: guardedSystemLookupOption });

    const finalize = (status: 'online' | 'offline') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ status, responseTime: Date.now() - startTime });
    };

    const timer = setTimeout(() => finalize('offline'), timeout);

    socket.once('connect', () => {
      clearTimeout(timer);
      if (blockedPeerError(hostname, socket.remoteAddress)) {
        finalize('offline');
        return;
      }
      socket.end();
      finalize('online');
    });

    socket.once('error', () => {
      clearTimeout(timer);
      finalize('offline');
    });
  });
}

export async function checkUdpEndpoint(website: Website): Promise<SocketCheckResult> {
  const now = Date.now();
  const cachedTargetMeta = buildCachedTargetMetadata(website);
  const refreshTargetMeta = shouldRefreshTargetMetadata(website);
  const targetMetaPromise = refreshTargetMeta
    ? buildTargetMetadataBestEffort(website.url)
    : Promise.resolve(cachedTargetMeta);
  const startTime = Date.now();

  // See applyObservedIp — the IP we actually dialed beats the stored one.
  let observedIp: string | undefined;
  let observedIpFamily: number | undefined;

  try {
    const { hostname, port } = parseSocketTarget(website.url, "udp:");
    const timeoutMs = CONFIG.getCheckTimeout(website);
    // Resolve through the SSRF guard first and send to that IP, so dgram
    // cannot resolve the name again to something else. Hostnames keep
    // resolving to IPv4, as they did when dgram did the lookup.
    const target = await resolvePublicAddress(hostname, hostname.includes(":") ? 6 : 4);
    observedIp = target.address;
    observedIpFamily = target.family;
    const socketType = target.family === 6 ? "udp6" : "udp4";

    const socketResult = await new Promise<SocketCheckResult>((resolve) => {
      let settled = false;
      const socket = dgram.createSocket(socketType);

      const finalize = (result: SocketCheckResult) => {
        if (settled) return;
        settled = true;
        socket.close();
        resolve(result);
      };

      const timeout = setTimeout(() => {
        finalize({
          status: 'online',
          responseTime: Date.now() - startTime,
          statusCode: 0,
          detailedStatus: 'UP',
          timings: {
            totalMs: Date.now() - startTime,
          },
        });
      }, timeoutMs);

      socket.once("message", () => {
        clearTimeout(timeout);
        finalize({
          status: 'online',
          responseTime: Date.now() - startTime,
          statusCode: 0,
          detailedStatus: 'UP',
          timings: {
            totalMs: Date.now() - startTime,
          },
        });
      });

      socket.once("error", (error) => {
        clearTimeout(timeout);
        finalize({
          status: 'offline',
          responseTime: Date.now() - startTime,
          statusCode: 0,
          error: error instanceof Error ? error.message : String(error),
          detailedStatus: 'DOWN',
          timings: {
            totalMs: Date.now() - startTime,
          },
        });
      });

      socket.connect(port, target.address, () => {
        // remoteAddress() is the peer we're actually sending to.
        try {
          const remote = socket.remoteAddress();
          if (remote?.address) {
            observedIp = remote.address;
            observedIpFamily = remote.family === "IPv6" ? 6 : 4;
          }
        } catch {
          // Socket already closed — fall back to the stored metadata.
        }
        socket.send(Buffer.alloc(0), (error) => {
          if (error) {
            clearTimeout(timeout);
            finalize({
              status: 'offline',
              responseTime: Date.now() - startTime,
              statusCode: 0,
              error: error instanceof Error ? error.message : String(error),
              detailedStatus: 'DOWN',
              timings: {
                totalMs: Date.now() - startTime,
              },
            });
          }
        });
      });
    });

    const targetMetaRaw = await targetMetaPromise;
    const targetMeta = applyObservedIp(
      mergeTargetMetadata(cachedTargetMeta, targetMetaRaw),
      observedIp,
      observedIpFamily
    );
    return {
      ...socketResult,
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  } catch (error) {
    const responseTime = Date.now() - startTime;
    const targetMetaRaw = await awaitWithTimeout(targetMetaPromise, 250);
    const targetMeta = applyObservedIp(
      targetMetaRaw ? mergeTargetMetadata(cachedTargetMeta, targetMetaRaw) : cachedTargetMeta,
      observedIp,
      observedIpFamily
    );
    return {
      status: 'offline',
      responseTime,
      statusCode: 0,
      error: error instanceof Error ? error.message : 'Unknown error',
      detailedStatus: 'DOWN',
      timings: { totalMs: responseTime },
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  }
}

// ── ICMP Ping Check ──

/** Strict hostname/IP validation to prevent command injection. */
const VALID_PING_HOST = /^[a-zA-Z0-9]([a-zA-Z0-9\-.]*[a-zA-Z0-9])?$/;

/**
 * Extract hostname from a ping:// URL.
 * Accepts: ping://example.com, ping://1.2.3.4
 */
const parsePingTarget = (rawUrl: string): string => {
  const urlObj = new URL(rawUrl);
  if (urlObj.protocol !== 'ping:') {
    throw new Error('Invalid protocol for ping check');
  }
  // URL parser puts hostname after ping:// into the pathname when protocol is non-standard.
  // Try hostname first, fall back to pathname.
  const host = urlObj.hostname || urlObj.pathname.replace(/^\/+/, '');
  if (!host) {
    throw new Error('Missing hostname for ping check');
  }
  if (!VALID_PING_HOST.test(host)) {
    throw new Error('Invalid hostname for ping check');
  }
  return host;
};

export async function checkPingEndpoint(website: Website): Promise<SocketCheckResult> {
  const now = Date.now();
  const cachedTargetMeta = buildCachedTargetMetadata(website);
  const refreshTargetMeta = shouldRefreshTargetMetadata(website);
  const targetMetaPromise = refreshTargetMeta
    ? buildTargetMetadataBestEffort(website.url)
    : Promise.resolve(cachedTargetMeta);
  const startTime = Date.now();

  try {
    // Resolve through the SSRF guard and ping the IP, not the name: ping would
    // otherwise resolve it again on its own.
    const host = (await resolvePublicAddress(parsePingTarget(website.url))).address;
    // Number of ICMP packets: user setting (1-5), default 3 for resilience against transient loss
    const packetCount = Math.min(5, Math.max(1, website.pingPackets ?? 3));
    // Per-packet timeout = total budget / packetCount, so worst-case (all packets lost)
    // stays within HTTP_TIMEOUT_MS. Floor at 1s so very small budgets still allow a probe.
    const totalBudgetS = Math.ceil(CONFIG.getCheckTimeout(website) / 1000);
    const timeoutS = Math.max(1, Math.floor(totalBudgetS / packetCount));

    // Use execFile (no shell) for safety.
    // With multiple packets, ping exits with code 0 if ANY packet is received.
    const processTimeoutS = packetCount * timeoutS + 2;
    const pingResult = await new Promise<SocketCheckResult>((resolve) => {
      const proc = execFile(
        'ping',
        ['-c', String(packetCount), '-W', String(timeoutS), host],
        { timeout: processTimeoutS * 1000 },
        (error, stdout) => {
          const elapsed = Date.now() - startTime;

          // Parse packet loss from summary: "3 packets transmitted, 2 received, 33.3% packet loss"
          const lossMatch = stdout?.match(/([\d.]+)%\s*packet loss/);
          const packetLoss = lossMatch ? parseFloat(lossMatch[1]) : undefined;

          if (error) {
            // With multi-packet, ping exits non-zero only if ALL packets were lost (100% loss)
            resolve({
              status: 'offline',
              responseTime: elapsed,
              statusCode: 0,
              error: `Ping failed: ${error.message}`,
              detailedStatus: 'DOWN',
              timings: { totalMs: elapsed },
              pingPacketLoss: packetLoss ?? 100,
            });
            return;
          }

          // Parse avg RTT from summary: "rtt min/avg/max/mdev = 0.1/0.5/0.9/0.1 ms"
          const rttSummaryMatch = stdout.match(/=\s*([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+)\s*ms/);
          const avgRtt = rttSummaryMatch ? parseFloat(rttSummaryMatch[2]) : undefined;

          // Fallback: parse single time= from last reply if summary parsing fails
          const rttMatch = stdout.match(/time[=<]([\d.]+)\s*ms/);
          const rtt = avgRtt ?? (rttMatch ? parseFloat(rttMatch[1]) : elapsed);

          // Parse TTL from ping output: "ttl=54" or "ttl=128"
          const ttlMatch = stdout.match(/ttl=(\d+)/i);
          const ttl = ttlMatch ? parseInt(ttlMatch[1], 10) : undefined;

          resolve({
            status: 'online',
            responseTime: Math.round(rtt * 100) / 100,
            statusCode: 0,
            detailedStatus: 'UP',
            timings: { totalMs: elapsed },
            pingTtl: ttl,
            pingPacketLoss: packetLoss ?? 0,
          });
        }
      );

      // Safety: kill process if it somehow hangs beyond our timeout
      setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
      }, (processTimeoutS + 1) * 1000);
    });

    const targetMetaRaw = await targetMetaPromise;
    const targetMeta = mergeTargetMetadata(cachedTargetMeta, targetMetaRaw);
    return {
      ...pingResult,
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  } catch (error) {
    const responseTime = Date.now() - startTime;
    const targetMetaRaw = await awaitWithTimeout(targetMetaPromise, 250);
    const targetMeta = targetMetaRaw
      ? mergeTargetMetadata(cachedTargetMeta, targetMetaRaw)
      : cachedTargetMeta;
    return {
      status: 'offline',
      responseTime,
      statusCode: 0,
      error: error instanceof Error ? error.message : 'Unknown error',
      detailedStatus: 'DOWN',
      timings: { totalMs: responseTime },
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  }
}

// ── WebSocket Check ──

const parseWebSocketTarget = (rawUrl: string): { hostname: string; port: number; path: string; secure: boolean } => {
  const urlObj = new URL(rawUrl);
  const secure = urlObj.protocol === 'wss:';
  if (urlObj.protocol !== 'ws:' && urlObj.protocol !== 'wss:') {
    throw new Error('Invalid protocol for WebSocket check');
  }
  const hostname = urlObj.hostname;
  if (!hostname) {
    throw new Error('Missing hostname for WebSocket check');
  }
  const defaultPort = secure ? 443 : 80;
  const port = urlObj.port ? Number(urlObj.port) : defaultPort;
  const path = (urlObj.pathname || '/') + (urlObj.search || '');
  return { hostname, port, path, secure };
};

export async function checkWebSocketEndpoint(website: Website): Promise<SocketCheckResult> {
  const now = Date.now();
  const cachedTargetMeta = buildCachedTargetMetadata(website);
  const refreshTargetMeta = shouldRefreshTargetMetadata(website);
  const targetMetaPromise = refreshTargetMeta
    ? buildTargetMetadataBestEffort(website.url)
    : Promise.resolve(cachedTargetMeta);
  const startTime = Date.now();

  try {
    const { hostname, port, path, secure } = parseWebSocketTarget(website.url);
    assertPublicHost(hostname);
    const timeoutMs = CONFIG.getCheckTimeout(website);

    // Generate WebSocket key per RFC 6455
    const wsKey = crypto.randomBytes(16).toString('base64');

    const wsResult = await new Promise<SocketCheckResult>((resolve) => {
      let settled = false;
      const finalize = (result: SocketCheckResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const timeout = setTimeout(() => {
        finalize({
          status: 'offline',
          responseTime: Date.now() - startTime,
          statusCode: -1,
          error: `WebSocket handshake timed out after ${timeoutMs}ms`,
          detailedStatus: 'DOWN',
          timings: { totalMs: Date.now() - startTime },
        });
        req.destroy();
      }, timeoutMs);

      const options = {
        hostname,
        port,
        path,
        method: 'GET' as const,
        headers: {
          'Upgrade': 'websocket',
          'Connection': 'Upgrade',
          'Sec-WebSocket-Key': wsKey,
          'Sec-WebSocket-Version': '13',
          'Host': port === 80 || port === 443 ? hostname : `${hostname}:${port}`,
        },
        timeout: timeoutMs,
        agent: false as const,
        lookup: guardedSystemLookupOption,
      };

      const handler = (res: http.IncomingMessage) => {
        clearTimeout(timeout);
        const elapsed = Date.now() - startTime;

        if (res.statusCode === 101) {
          finalize({
            status: 'online',
            responseTime: elapsed,
            statusCode: 101,
            detailedStatus: 'UP',
            timings: { totalMs: elapsed },
          });
        } else {
          finalize({
            status: 'offline',
            responseTime: elapsed,
            statusCode: res.statusCode || 0,
            error: `WebSocket upgrade failed: HTTP ${res.statusCode}`,
            detailedStatus: 'DOWN',
            timings: { totalMs: elapsed },
          });
        }
        res.socket?.destroy();
      };

      const req = secure
        ? https.request({ ...options, rejectUnauthorized: website.ignoreSslErrors !== true }, handler)
        : http.request(options, handler);

      req.on('upgrade', (_res: http.IncomingMessage, socket: net.Socket) => {
        clearTimeout(timeout);
        const elapsed = Date.now() - startTime;
        finalize({
          status: 'online',
          responseTime: elapsed,
          statusCode: 101,
          detailedStatus: 'UP',
          timings: { totalMs: elapsed },
        });
        socket.destroy();
      });

      req.on('error', (error: Error) => {
        clearTimeout(timeout);
        finalize({
          status: 'offline',
          responseTime: Date.now() - startTime,
          statusCode: 0,
          error: error.message,
          detailedStatus: 'DOWN',
          timings: { totalMs: Date.now() - startTime },
        });
      });

      req.on('timeout', () => {
        req.destroy();
      });

      req.end();
    });

    const targetMetaRaw = await targetMetaPromise;
    const targetMeta = mergeTargetMetadata(cachedTargetMeta, targetMetaRaw);
    return {
      ...wsResult,
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  } catch (error) {
    const responseTime = Date.now() - startTime;
    const targetMetaRaw = await awaitWithTimeout(targetMetaPromise, 250);
    const targetMeta = targetMetaRaw
      ? mergeTargetMetadata(cachedTargetMeta, targetMetaRaw)
      : cachedTargetMeta;
    return {
      status: 'offline',
      responseTime,
      statusCode: 0,
      error: error instanceof Error ? error.message : 'Unknown error',
      detailedStatus: 'DOWN',
      timings: { totalMs: responseTime },
      targetHostname: targetMeta.hostname,
      targetIp: targetMeta.ip,
      targetIpsJson: targetMeta.ipsJson,
      targetIpFamily: targetMeta.ipFamily,
      targetCountry: targetMeta.geo?.country,
      targetRegion: targetMeta.geo?.region,
      targetCity: targetMeta.geo?.city,
      targetLatitude: targetMeta.geo?.latitude,
      targetLongitude: targetMeta.geo?.longitude,
      targetAsn: targetMeta.geo?.asn,
      targetOrg: targetMeta.geo?.org,
      targetIsp: targetMeta.geo?.isp,
      targetMetadataLastChecked: refreshTargetMeta ? now : undefined,
    };
  }
}
