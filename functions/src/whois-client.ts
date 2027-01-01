/**
 * WHOIS Client for Domain Intelligence
 *
 * Provides WHOIS fallback when RDAP is rate-limited (e.g., Nominet .uk 429s).
 * Uses raw TCP port 43 via Node.js `net` module (zero dependencies).
 * Returns the same RdapDomainInfo interface for seamless integration.
 */

import net from 'net';
import type { RdapDomainInfo } from './rdap-client';
import { daysUntil } from './domain-expiry-policy';
import { assertPublicHost, guardedSystemLookupOption } from './ssrf-guard';

// WHOIS port per RFC 3912
const WHOIS_PORT = 43;

// Timeout for WHOIS TCP connections (8s leaves headroom within 10s total budget)
const WHOIS_TIMEOUT_MS = 8000;

// Hardcoded WHOIS servers for common TLDs (avoids IANA referral roundtrip)
const WHOIS_SERVERS: Record<string, string> = {
  // gTLDs
  com: 'whois.verisign-grs.com',
  net: 'whois.verisign-grs.com',
  org: 'whois.pir.org',
  info: 'whois.afilias.net',
  biz: 'whois.biz',
  io: 'whois.nic.io',
  dev: 'whois.nic.google',
  app: 'whois.nic.google',
  xyz: 'whois.nic.xyz',
  me: 'whois.nic.me',
  co: 'whois.registry.co',
  ai: 'whois.nic.ai',
  tech: 'whois.nic.tech',
  online: 'whois.nic.online',
  site: 'whois.nic.site',
  // ccTLDs
  uk: 'whois.nic.uk',
  de: 'whois.denic.de',
  fr: 'whois.nic.fr',
  nl: 'whois.sidn.nl',
  eu: 'whois.eu',
  au: 'whois.auda.org.au',
  ca: 'whois.cira.ca',
  jp: 'whois.jprs.jp',
  in: 'whois.registry.in',
  br: 'whois.registro.br',
  it: 'whois.nic.it',
  se: 'whois.iis.se',
  ch: 'whois.nic.ch',
  nz: 'whois.srs.net.nz',
  ru: 'whois.tcinet.ru',
  pl: 'whois.dns.pl',
  be: 'whois.dns.be',
  za: 'whois.registry.net.za',
  dk: 'whois.dk-hostmaster.dk',
  no: 'whois.norid.no',
  fi: 'whois.fi',
  at: 'whois.nic.at',
  pt: 'whois.dns.pt',
  ie: 'whois.iedr.ie',
  cz: 'whois.nic.cz',
  kr: 'whois.kr',
  us: 'whois.nic.us',
  mx: 'whois.mx',
  cl: 'whois.nic.cl',
  sg: 'whois.sgnic.sg',
  hk: 'whois.hkirc.hk',
  tw: 'whois.twnic.net.tw',
  mc: 'whois.nic.mc',
  es: 'whois.nic.es',
  lu: 'whois.dns.lu',
  li: 'whois.nic.li',
  is: 'whois.isnic.is',
  im: 'whois.nic.im',
  gg: 'whois.gg',
  je: 'whois.je',
  lt: 'whois.domreg.lt',
  lv: 'whois.nic.lv',
  ee: 'whois.tld.ee',
  sk: 'whois.sk-nic.sk',
  hu: 'whois.nic.hu',
  si: 'whois.register.si',
  hr: 'whois.dns.hr',
  bg: 'whois.register.bg',
  ro: 'whois.rotld.ro',
  tv: 'whois.nic.tv',
  cc: 'whois.nic.cc',
  fm: 'whois.nic.fm',
};

// TLD-specific query formats (some registries require special prefixes)
const WHOIS_QUERY_FORMAT: Record<string, (domain: string) => string> = {
  // DENIC requires "-T dn" prefix for .de domain lookups
  de: (domain) => `-T dn ${domain}`,
};

// In-memory cache for IANA-resolved WHOIS servers (persists across warm invocations)
const whoisServerCache = new Map<string, string>();

// ── Per-server throttle + result cache ──────────────────────────────

// Minimum delay between queries to the same WHOIS server (ms).
// Nominet allows ~20 queries/min; 2s spacing keeps us well under that.
const WHOIS_PER_SERVER_DELAY_MS = 2000;

// Cache TTL for parsed WHOIS results (5 min). Covers bulk operations within
// a single scheduled function execution without re-querying the same domain.
const WHOIS_RESULT_CACHE_TTL_MS = 5 * 60 * 1000;

// Tracks the last query timestamp per WHOIS server for throttling
const lastQueryTime = new Map<string, number>();

// Caches parsed results per domain to avoid duplicate queries
const resultCache = new Map<string, { data: RdapDomainInfo; expiresAt: number }>();

/**
 * Wait until at least WHOIS_PER_SERVER_DELAY_MS has elapsed since the last
 * query to the given server. Returns immediately if enough time has passed.
 */
async function throttleForServer(server: string): Promise<void> {
  const last = lastQueryTime.get(server);
  if (last) {
    const elapsed = Date.now() - last;
    if (elapsed < WHOIS_PER_SERVER_DELAY_MS) {
      await new Promise((resolve) =>
        setTimeout(resolve, WHOIS_PER_SERVER_DELAY_MS - elapsed)
      );
    }
  }
  lastQueryTime.set(server, Date.now());
}

/**
 * Raw TCP WHOIS query to a WHOIS server
 */
function rawWhoisQuery(server: string, query: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    // The server name can come from an IANA referral or a registry's reply, so
    // it gets the same public-address guard as a probe target.
    try {
      assertPublicHost(server);
    } catch (err) {
      reject(err);
      return;
    }
    const socket = net.createConnection({
      port: WHOIS_PORT,
      host: server,
      lookup: guardedSystemLookupOption,
    });

    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`WHOIS query to ${server} timed out after ${WHOIS_TIMEOUT_MS}ms`));
    }, WHOIS_TIMEOUT_MS);

    socket.on('connect', () => {
      socket.write(`${query}\r\n`);
    });

    socket.on('data', (chunk) => {
      chunks.push(chunk);
    });

    socket.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf-8'));
    });

    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`WHOIS query to ${server} failed: ${err.message}`));
    });
  });
}

/**
 * Get the WHOIS server for a TLD.
 * Checks hardcoded map first, then queries IANA referral as fallback.
 */
async function getWhoisServer(tld: string): Promise<string> {
  const lower = tld.toLowerCase();

  // 1. Hardcoded map (fast path)
  if (WHOIS_SERVERS[lower]) return WHOIS_SERVERS[lower];

  // 2. In-memory cache from previous IANA lookups
  if (whoisServerCache.has(lower)) return whoisServerCache.get(lower)!;

  // 3. IANA referral query
  const ianaResponse = await rawWhoisQuery('whois.iana.org', lower);
  const match = ianaResponse.match(/whois:\s+(\S+)/i);
  if (!match) {
    throw new Error(`No WHOIS server found for TLD: .${tld}`);
  }

  const server = match[1];
  whoisServerCache.set(lower, server);
  return server;
}

// ── Response Parsing ──────────────────────────────────────────────────

/**
 * Regex patterns for extracting fields from WHOIS responses.
 * Ordered by commonality — first match wins for single-value fields.
 */
const FIELD_PATTERNS = {
  expiryDate: [
    /Registry Expiry Date:\s*(.+)/i,
    /Expiry date:\s*\n?\s*(.+)/i,
    /Expiration Date:\s*(.+)/i,
    /Expiry Date:\s*(.+)/i,
    /Expire Date:\s*(.+)/i,
    /Expires on:\s*(.+)/i,
    /expires:\s*(.+)/i,
    /paid-till:\s*(.+)/i,
    /Renewal date:\s*\n?\s*(.+)/i,
    /^Valid Until:\s*(.+)/im,     // SK-NIC .sk
    /^Expiration Time:\s*(.+)/im, // CNNIC .cn
    /^Expire:\s*(.+)/im,          // .ee
    /^Expires on\.*:\s*(.+)/im,   // .tr: "Expires on..............: 2027-Aug-22."
  ],
  createdDate: [
    /Creation Date:\s*(.+)/i,
    /Registered on:\s*\n?\s*(.+)/i,
    /Registration Date:\s*(.+)/i,
    /created:\s*(.+)/i,
    /Registered:\s*(.+)/i,
    /^Registration Time:\s*(.+)/im, // CNNIC .cn
    /^Created on\.*:\s*(.+)/im,     // .tr
  ],
  updatedDate: [
    /Updated Date:\s*(.+)/i,
    /Last updated:\s*\n?\s*(.+)/i,
    /Last Update:\s*(.+)/i,
    /last-modified:\s*(.+)/i,
    /Modified:\s*(.+)/i,
    /^Changed:\s*(.+)/im,  // DENIC .de format
    /^Updated:\s*(.+)/im,  // SK-NIC .sk: the first one is the domain's own
  ],
  registrar: [
    /Registrar:\s*\n?\s*(.+)/i,
    /Registrar Name:\s*(.+)/i,
    /Sponsoring Registrar:\s*(.+)/i,
  ],
  registrarUrl: [
    /Registrar URL:\s*(.+)/i,
    /^\s*URL:\s*(https?:\/\/\S+)/im,  // Nominet: "URL: https://..." under Registrar block
  ],
  nameserver: [
    /Name Server:\s*(\S+)/gi,
    /Name servers:\s*\n?\s*(\S+)/gi,
    /Nameserver:\s*(\S+)/gi,
    /nserver:\s*(\S+)/gi,
  ],
  status: [
    /Domain Status:\s*(\S+)/gi,
    /Registration status:\s*\n?\s*(.+)/gi,
    /Status:\s*(.+)/gi,
  ],
};

// Month name map for manual date parsing
const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

/**
 * Endings whose registry writes a numeric date with the day first and the year
 * last ("03/02/2027" is 3 February). Seen in live answers, January 2027.
 */
const DAY_FIRST_TLDS = new Set(['pt', 'rs', 'hk', 'im', 'uk']);

/** Time zones a registry writes by name, in minutes from UTC. */
const NAMED_ZONES: Record<string, number> = { z: 0, utc: 0, gmt: 0, clst: -180, clt: -240 };

const TIME = /(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(?:([+-])(\d{2}):?(\d{2})|([a-z]{1,5})\b)?/i;

/**
 * Parse a date from a WHOIS answer, or undefined when we cannot be sure of it.
 *
 * Never through new Date(): that reads 03/02/2027 as 2 March, so a warning
 * would come a month late. Understood are year first (2027-02-03, 2027.2.3,
 * 2027/02/03), a written month in any order (3-Feb-2027, Feb 3 2027,
 * 2027-Feb-03) and year last (03/02/2027, 03.02.2027, 03-02-2027). The last one
 * needs to know the registry, or a day above 12 that settles the order.
 *
 * A date without a time is midnight UTC. A time without a zone is read as UTC,
 * never in the zone of the machine: our servers are not all in the same one.
 */
export function parseWhoisDate(dateStr: string, tld: string): number | undefined {
  const text = dateStr.trim();
  const time = text.match(TIME);
  const date = time ? text.replace(time[0], ' ') : text;

  let ymd: [number, number, number] | undefined;
  const yearFirst = date.match(/^\s*(\d{4})[-/.]\s*(\d{1,2})[-/.]\s*(\d{1,2})(?!\d)/);
  const yearLast = date.match(/^\s*(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?!\d)/);
  if (yearFirst) {
    ymd = [Number(yearFirst[1]), Number(yearFirst[2]), Number(yearFirst[3])];
  } else if (yearLast) {
    const [a, b, year] = yearLast.slice(1).map(Number);
    if (DAY_FIRST_TLDS.has(tld.toLowerCase()) || a > 12) ymd = [year, b, a];
    else if (b > 12) ymd = [year, a, b];
  } else {
    const month = (date.match(/[a-z]{3,}/gi) ?? []).map((word) => MONTHS[word.toLowerCase()]).find((m) => m !== undefined);
    const year = date.match(/(?<!\d)\d{4}(?!\d)/);
    const day = date.match(/(?<!\d)\d{1,2}(?!\d)/);
    if (month !== undefined && year && day) ymd = [Number(year[0]), month + 1, Number(day[0])];
  }
  if (!ymd) return undefined;

  const [year, month, day] = ymd;
  const midnight = new Date(Date.UTC(year, month - 1, day));
  // Date rolls 31 February over into March. That is not a date.
  if (year < 1980 || midnight.getUTCMonth() !== month - 1 || midnight.getUTCDate() !== day) return undefined;
  if (!time) return midnight.getTime();

  const [hours, minutes, seconds] = [time[1], time[2], time[3] ?? '0'].map(Number);
  if (hours > 23 || minutes > 59 || seconds > 60) return midnight.getTime();
  const sign = time[4];
  const offset: number | undefined = sign
    ? (sign === '-' ? -1 : 1) * (Number(time[5]) * 60 + Number(time[6]))
    : NAMED_ZONES[time[7]?.toLowerCase() ?? ''];
  // No zone, or a name we do not know: at most some hours off.
  return Date.UTC(year, month - 1, day, hours, minutes, seconds) - (offset ?? 0) * 60_000;
}

/**
 * Extract the first matching value for a set of regex patterns (single-value field).
 */
function extractFirst(raw: string, patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (match) return match[1].trim();
  }
  return undefined;
}

/**
 * Extract all matches for a set of regex patterns (multi-value field like nameservers).
 */
function extractAll(raw: string, patterns: RegExp[]): string[] {
  for (const pattern of patterns) {
    const results: string[] = [];
    const re = new RegExp(pattern.source, pattern.flags);
    let match;
    while ((match = re.exec(raw)) !== null) {
      results.push(match[1].trim());
    }
    if (results.length > 0) return results;
  }
  return [];
}

/**
 * TLD-specific post-processors to fix registry-specific quirks.
 * Runs after generic parsing, can override fields using the raw response.
 */
const TLD_POST_PROCESSORS: Record<string, (result: RdapDomainInfo, raw: string) => void> = {
  it: (result, raw) => {
    // NIC.it uses a block format for registrar:
    //   Registrar
    //     Organization:     Example Registrar s.r.l.
    //     Name:             EXAMPLE-REG
    //     Web:              https://www.example.it
    if (!result.registrar) {
      const registrarBlock = raw.match(/^Registrar\n((?:\s+\S.*\n?)+)/im);
      if (registrarBlock) {
        const orgMatch = registrarBlock[1].match(/Organization:\s*(.+)/i);
        if (orgMatch) {
          result.registrar = orgMatch[1].trim();
        }
        if (!result.registrarUrl) {
          const webMatch = registrarBlock[1].match(/Web:\s*(https?:\/\/\S+)/i);
          if (webMatch) {
            result.registrarUrl = webMatch[1].trim();
          }
        }
      }
    }

    // NIC.it lists nameservers as indented lines under "Nameservers":
    //   Nameservers
    //     dns1.example.com
    //     dns2.example.com
    if (!result.nameservers?.length) {
      const nsBlockMatch = raw.match(/^Nameservers\n((?:\s+\S.*\n?)+)/im);
      if (nsBlockMatch) {
        const nameservers: string[] = [];
        for (const line of nsBlockMatch[1].split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const hostname = trimmed.split(/\s+/)[0];
          if (hostname && hostname.includes('.')) {
            nameservers.push(hostname.toLowerCase());
          }
        }
        if (nameservers.length > 0) {
          result.nameservers = nameservers;
        }
      }
    }
  },

  de: (result, raw) => {
    // DENIC uses "Status: connect" (not standard EPP status codes)
    // Map to a recognisable status if generic parsing didn't pick it up
    if (!result.registryStatus?.length) {
      const statusMatch = raw.match(/^Status:\s*(.+)/im);
      if (statusMatch) {
        result.registryStatus = [statusMatch[1].trim()];
      }
    }

    // DENIC lists nameservers as "Nserver:" (capital N) — generic nserver pattern
    // already handles this, but DENIC sometimes includes IPs after the hostname
    if (result.nameservers?.length) {
      result.nameservers = result.nameservers.map((ns) =>
        ns.split(/\s+/)[0].toLowerCase()
      );
    }
  },

  uk: (result, raw) => {
    // Strip Nominet "[Tag = ...]" from registrar names
    // e.g., "Markmonitor Inc. [Tag = MARKMONITOR]" → "Markmonitor Inc."
    if (result.registrar) {
      result.registrar = result.registrar
        .replace(/\s*\[Tag\s*=\s*[^\]]+\]\s*$/, '')
        .trim();
    }

    // Nominet lists nameservers as an indented block under "Name servers:"
    // Each line has: hostname [optional IPs]. Generic pattern only captures the first.
    const nsBlockMatch = raw.match(/Name servers:\n((?:\s+\S.*\n?)+)/i);
    if (nsBlockMatch) {
      const nameservers: string[] = [];
      for (const line of nsBlockMatch[1].split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // First token is the hostname; rest are IPs
        const hostname = trimmed.split(/\s+/)[0];
        if (hostname && hostname.includes('.')) {
          nameservers.push(hostname.toLowerCase());
        }
      }
      if (nameservers.length > 0) {
        result.nameservers = nameservers;
      }
    }
  },
};

/**
 * Parse a raw WHOIS response into the RdapDomainInfo interface.
 */
export function parseWhoisResponse(rawInput: string, tld: string): RdapDomainInfo {
  // Normalize line endings — WHOIS uses \r\n but our regexes expect \n.
  // Also collapse whitespace before `:` so aligned-column registries
  // (e.g., NIC Monaco's "Expires on         : 2027-01-08") match the
  // standard `Field:\s*value` patterns below.
  const raw = rawInput
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+:/g, ':');
  const result: RdapDomainInfo = {};

  // Single-value fields
  const expiryStr = extractFirst(raw, FIELD_PATTERNS.expiryDate);
  if (expiryStr) result.expiryDate = parseWhoisDate(expiryStr, tld);

  const createdStr = extractFirst(raw, FIELD_PATTERNS.createdDate);
  if (createdStr) result.createdDate = parseWhoisDate(createdStr, tld);

  const updatedStr = extractFirst(raw, FIELD_PATTERNS.updatedDate);
  if (updatedStr) result.updatedDate = parseWhoisDate(updatedStr, tld);

  result.registrar = extractFirst(raw, FIELD_PATTERNS.registrar);
  result.registrarUrl = extractFirst(raw, FIELD_PATTERNS.registrarUrl);

  // Multi-value fields
  const nameservers = extractAll(raw, FIELD_PATTERNS.nameserver);
  if (nameservers.length > 0) {
    result.nameservers = nameservers.map((ns) => ns.toLowerCase());
  }

  const statuses = extractAll(raw, FIELD_PATTERNS.status);
  if (statuses.length > 0) {
    result.registryStatus = statuses;
  }

  // TLD-specific cleanup
  const postProcessor = TLD_POST_PROCESSORS[tld.toLowerCase()];
  if (postProcessor) postProcessor(result, raw);

  // Calculate daysUntilExpiry (same logic as RDAP parser)
  if (result.expiryDate) {
    result.daysUntilExpiry = daysUntil(result.expiryDate, Date.now());
  }

  return result;
}

// ── Public API ────────────────────────────────────────────────────────

/**
 * Query WHOIS for domain registration data.
 * Returns the same RdapDomainInfo interface as the RDAP client.
 */
export async function queryWhois(domain: string): Promise<RdapDomainInfo> {
  // Check result cache first (avoids re-querying during bulk operations)
  const cached = resultCache.get(domain);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const tld = domain.split('.').pop()!.toLowerCase();
  const server = await getWhoisServer(tld);

  // Throttle: wait if we queried this server too recently
  await throttleForServer(server);

  // Use TLD-specific query format if available (e.g., DENIC requires "-T dn" prefix)
  const queryFormatter = WHOIS_QUERY_FORMAT[tld];
  const query = queryFormatter ? queryFormatter(domain) : domain;

  const raw = await rawWhoisQuery(server, query);

  // Check for rate-limit / block responses (Nominet returns error with seconds until replenishment)
  if (/quota exceeded|rate limit|query limit|blocked/i.test(raw.slice(0, 500))) {
    throw new Error(`WHOIS rate limited by ${server}`);
  }

  // Check for "not found" responses
  if (
    raw.length < 50 ||
    /no match|not found|no data|no entries found|this domain cannot be registered/i.test(raw.slice(0, 300))
  ) {
    throw new Error(`Domain not found in WHOIS: ${domain}`);
  }

  const result = parseWhoisResponse(raw, tld);

  // If we got nothing useful, report it
  if (!result.expiryDate && !result.registrar && !result.nameservers?.length && !result.registryStatus?.length) {
    throw new Error(`WHOIS response for ${domain} could not be parsed`);
  }

  // Cache the result for subsequent lookups within this execution
  resultCache.set(domain, {
    data: result,
    expiresAt: Date.now() + WHOIS_RESULT_CACHE_TTL_MS,
  });

  return result;
}
