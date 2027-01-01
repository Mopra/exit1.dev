import type { AddWebsiteRequest } from '../api/types';
import { hostOf, hostProblem } from './monitor-host.ts';
import { isUptimeRobotTemplate, rowsFromTemplate } from './uptimerobot-import.ts';

/**
 * Bulk Import: from pasted addresses or a CSV to the checks we ask the server
 * for. Pure rules: no network, no React. The server has the last word on every
 * row (bulkAddChecks in functions/src/checks.ts).
 */

const CHECK_TYPES = ['website', 'rest_endpoint', 'tcp', 'udp', 'ping', 'websocket', 'redirect'] as const;
export type CheckType = (typeof CHECK_TYPES)[number];

export interface ParsedCheck extends AddWebsiteRequest {
  name: string;
}

/** A row that can't become a check, and why. */
export interface LeftOutRow {
  address: string;
  reason: string;
}

export interface ParsedImport {
  checks: ParsedCheck[];
  leftOut: LeftOutRow[];
}

const WEB_TYPES: CheckType[] = ['website', 'rest_endpoint', 'redirect'];

/** What other tools, our API and our CSV export call the same types. */
const TYPE_ALIASES: Record<string, CheckType> = {
  http: 'website',
  https: 'website',
  rest: 'rest_endpoint',
  api: 'rest_endpoint',
  port: 'tcp',
  icmp: 'ping',
};

/** Types an export can hold that need more than a CSV row to set up. */
export const TYPES_LEFT_OUT: Record<string, string> = {
  dns: "DNS checks can't be imported. Add it with Add Check.",
  heartbeat: "Heartbeats can't be imported. Add it with Add Check.",
  domain: "Domain checks can't be imported. Add it from Domain Intelligence.",
  llm: "LLM checks can't be imported.",
};

/** An address that starts with one of these says itself what kind of check it is. */
const TYPE_BY_SCHEME: Record<string, CheckType> = {
  tcp: 'tcp',
  udp: 'udp',
  ping: 'ping',
  ws: 'websocket',
  wss: 'websocket',
};

/**
 * The address in the form the server takes for its type: https://, tcp://,
 * udp://, ping:// or wss://. People write the host alone, so it is added here.
 */
export function readAddress(raw: string, wantedType: CheckType): { url: string; type: CheckType } | { problem: string } {
  const given = raw.trim();
  const scheme = given.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase();
  const type = (scheme && TYPE_BY_SCHEME[scheme]) || wantedType;
  const bare = scheme ? given.slice(scheme.length + 3) : given;

  // Our probes for these send no login, so the server would answer with an error.
  const isWeb = WEB_TYPES.includes(type);
  if (!isWeb && bare.split(/[/?#]/)[0].includes('@')) return { problem: "We can't log in with this type of check." };

  if (type === 'tcp' || type === 'udp' || type === 'ping') {
    const host = hostOf(bare);
    if (!host) return { problem: 'This is not a valid address.' };
    const problem = hostProblem(type, host);
    if (problem) return { problem };
    if (type === 'ping') return { url: `ping://${host}`, type };

    // "2001:db8::1" ends in digits too, but that is no port.
    const hostAndPort = bare.split(/[/?#]/)[0];
    const port = Number(hostAndPort.match(/^(?:[^:]+|.*\]):(\d+)$/)?.[1]);
    if (!(port >= 1)) return { problem: 'Add the port, like db.example.com:5432.' };
    return { url: `${type}://${host}:${port}`, type };
  }

  if (scheme && scheme !== 'http' && scheme !== 'https' && isWeb) {
    return { problem: 'This is not a web address.' };
  }
  let url = scheme ? given : `https://${given}`;
  if (type === 'websocket') {
    const host = hostOf(bare);
    if (!host) return { problem: 'This is not a valid address.' };
    const problem = hostProblem(type, host);
    if (problem) return { problem };
    url = `${scheme === 'ws' || scheme === 'http' ? 'ws' : 'wss'}://${bare}`;
  }
  try {
    // "https://https://acme.com" and "https:/acme.com" would watch a host called "https".
    if (/^https?$/.test(new URL(url).hostname)) return { problem: 'Write https:// once, like https://acme.com.' };
    return { url, type };
  } catch {
    return { problem: 'This is not a valid address.' };
  }
}

// Known CSV column tokens, used to detect when pasted content is actually CSV
// and route it through parseCSV instead of treating each line as `url,name`.
const KNOWN_CSV_COLUMNS = new Set([
  'url', 'name', 'type', 'http_method', 'expected_status_codes',
  'check_frequency', 'response_time_limit', 'down_confirmation_attempts',
  'cache_control_no_cache', 'request_headers', 'request_body',
  'response_contains_text', 'response_json_path', 'response_expected_value',
  'redirect_expected_target', 'redirect_match_mode',
  // Aliases
  'source_url', 'status', 'status_code', 'status_codes', 'check_name',
  'display_name', 'redirect_target', 'target_url', 'target', 'redirect_match',
  'expected_target', 'match_mode', 'frequency', 'interval',
  // UptimeRobot's Bulk Upload template
  'url_ip', 'friendly_name',
]);

/** Without the empty lines around it. A tab at the very start is an empty first cell, so it stays. */
const withoutBlankEdges = (content: string): string => content.replace(/^\s*\n/, '').trimEnd();

const columnName = (header: string): string =>
  header.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');

/**
 * Header and rows of a CSV. Excel writes semicolons in much of Europe, and a
 * copied sheet has tabs, so the separator that gives most known columns wins.
 */
function readTable(content: string): { columns: string[]; knownColumns: number; rows: string[][] } {
  const [head, ...lines] = withoutBlankEdges(content).split('\n');
  let best = { separator: ',', columns: [] as string[], knownColumns: -1 };
  for (const separator of [',', ';', '\t']) {
    const columns = parseCSVLine(head, separator).map(columnName);
    const knownColumns = columns.filter(c => KNOWN_CSV_COLUMNS.has(c)).length;
    if (knownColumns > best.knownColumns) best = { separator, columns, knownColumns };
  }
  const rows = lines.map(line => parseCSVLine(line, best.separator));
  return { columns: best.columns, knownColumns: best.knownColumns, rows };
}

export function contentLooksLikeCSV(content: string): boolean {
  return readTable(withoutBlankEdges(content).split('\n')[0]).knownColumns >= 2;
}

/** A filled-in UptimeRobot upload template, or null when the content is something else. */
export function parseUptimeRobotTemplate(content: string, minIntervalSeconds: number): ParsedImport | null {
  const { columns, rows } = readTable(content);
  if (!isUptimeRobotTemplate(columns)) return null;
  const read = rowsFromTemplate(columns, rows, minIntervalSeconds);
  return {
    checks: read.flatMap(row => row.request ? [{ ...row.request, name: row.name }] : []),
    leftOut: read.flatMap(row => row.blocked ? [{ address: row.address || row.name, reason: row.blocked }] : []),
  };
}

// Parse plain text URLs (one per line)
export function parsePlainText(content: string, type: CheckType): ParsedImport {
  const lines = content.trim().split('\n');
  const checks: ParsedCheck[] = [];
  const leftOut: LeftOutRow[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Safety net: skip a leading CSV-header-looking line so users who paste a
    // template don't see the header row turn into a broken check.
    if (idx === 0 && contentLooksLikeCSV(trimmed)) continue;

    // Check if it's a URL or URL with name (tab/comma separated)
    const parts = trimmed.split(/[\t,]/);
    const address = readAddress(parts[0], type);
    if ('problem' in address) {
      leftOut.push({ address: parts[0].trim() || trimmed, reason: address.problem });
      continue;
    }
    checks.push({ ...address, name: parts[1]?.trim() || nameFromUrl(address.url) });
  }

  return { checks, leftOut };
}

// Parse a single CSV field (handles quoted values)
function parseCSVField(field: string): string {
  const trimmed = field.trim();
  // Remove surrounding quotes and unescape double quotes
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

// Parse a CSV line into fields (handles quoted fields with commas)
export function parseCSVLine(line: string, separator = ','): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        // Escaped quote
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === separator && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  
  return fields.map(parseCSVField);
}

const NO_HEADER = 'The first row must hold the column names, like name,url.';

// Parse CSV content with all settings
export function parseCSV(content: string, defaultType: CheckType): ParsedImport {
  const table = readTable(content);
  const firstLine = withoutBlankEdges(content).split('\n')[0];
  const headerLine = firstLine.toLowerCase();
  const checks: ParsedCheck[] = [];
  const leftOut: LeftOutRow[] = [];
  
  // Parse header to determine column mapping
  const hasHeader = headerLine.includes('url') || headerLine.includes('name');
  
  let columnMap: Map<string, number>;
  
  if (hasHeader) {
    columnMap = new Map(table.columns.map((column, index) => [column, index]));
    // Map common alternative header names
    const aliases: Array<[string, string]> = [
      ['source_url', 'url'],
      ['status', 'expected_status_codes'],
      ['status_code', 'expected_status_codes'],
      ['status_codes', 'expected_status_codes'],
      ['check_name', 'name'],
      ['display_name', 'name'],
      ['redirect_target', 'redirect_expected_target'],
      ['target_url', 'redirect_expected_target'],
      ['target', 'redirect_expected_target'],
      ['redirect_match', 'redirect_expected_target'],
      ['expected_target', 'redirect_expected_target'],
      ['match_mode', 'redirect_match_mode'],
      ['frequency', 'check_frequency'],
      ['interval', 'check_frequency'],
    ];
    for (const [from, to] of aliases) {
      if (!columnMap.has(to) && columnMap.has(from)) {
        columnMap.set(to, columnMap.get(from)!);
      }
    }
  } else {
    // Default: name, url
    columnMap = new Map([['name', 0], ['url', 1]]);
  }
  
  const urlIndex = columnMap.get('url');
  if (urlIndex === undefined) {
    return { checks, leftOut: [{ address: firstLine.trim(), reason: table.knownColumns > 0 ? 'The first row has no "url" column.' : NO_HEADER }] };
  }

  const rows = hasHeader ? table.rows : [parseCSVLine(firstLine), ...table.rows];

  for (const fields of rows) {
    if (!fields.some(Boolean)) continue;

    // Every cell after an unquoted separator sits in the wrong column.
    if (hasHeader && fields.slice(table.columns.length).some(Boolean)) {
      leftOut.push({
        address: fields[urlIndex] || fields[0],
        reason: 'This row has more cells than the first row. Put quotes around a cell that holds a separator, like "200;301".',
      });
      continue;
    }

    // Get URL (required)
    if (!fields[urlIndex]) {
      leftOut.push({
        address: fields.filter(Boolean).join(', '),
        reason: hasHeader ? 'This row has no address in the "url" column.' : NO_HEADER,
      });
      continue;
    }

    const typeIndex = columnMap.get('type');
    const typeValue = typeIndex !== undefined ? fields[typeIndex]?.toLowerCase() : undefined;
    if (typeValue && TYPES_LEFT_OUT[typeValue]) {
      leftOut.push({ address: fields[urlIndex], reason: TYPES_LEFT_OUT[typeValue] });
      continue;
    }
    // "http" says no more than web, so it does not turn a redirect into a website.
    const isAnyWeb = (typeValue === 'http' || typeValue === 'https') && WEB_TYPES.includes(defaultType);
    const rowType = CHECK_TYPES.find(t => t === typeValue)
      ?? (isAnyWeb ? defaultType : TYPE_ALIASES[typeValue ?? ''])
      ?? defaultType;

    const address = readAddress(fields[urlIndex], rowType);
    if ('problem' in address) {
      leftOut.push({ address: fields[urlIndex], reason: address.problem });
      continue;
    }

    // Build the check request
    const check: ParsedCheck = { ...address, name: '' };

    // Name
    const nameIndex = columnMap.get('name');
    if (nameIndex !== undefined && fields[nameIndex]) {
      check.name = fields[nameIndex];
    } else {
      check.name = nameFromUrl(check.url);
    }
    
    // HTTP Method
    const methodIndex = columnMap.get('http_method');
    if (methodIndex !== undefined && fields[methodIndex]) {
      const methodValue = fields[methodIndex].toUpperCase();
      if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(methodValue)) {
        check.httpMethod = methodValue as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
      }
    }
    
    // Expected Status Codes (comma-separated or single value)
    const statusIndex = columnMap.get('expected_status_codes');
    if (statusIndex !== undefined && fields[statusIndex]) {
      const codes = fields[statusIndex].split(/[,;]/).map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n) && n >= 100 && n < 600);
      if (codes.length > 0) {
        check.expectedStatusCodes = codes;
      }
    }
    
    // Check Frequency (minutes)
    const freqIndex = columnMap.get('check_frequency');
    if (freqIndex !== undefined && fields[freqIndex]) {
      const freq = parseInt(fields[freqIndex], 10);
      if (!isNaN(freq) && freq > 0) {
        check.checkFrequency = freq;
      }
    }
    
    // Response Time Limit (ms) - still supported if manually added
    const rtlIndex = columnMap.get('response_time_limit');
    if (rtlIndex !== undefined && fields[rtlIndex]) {
      const limit = parseInt(fields[rtlIndex], 10);
      if (!isNaN(limit) && limit > 0) {
        check.responseTimeLimit = limit;
      }
    }
    
    // Down Confirmation Attempts
    const dcaIndex = columnMap.get('down_confirmation_attempts');
    if (dcaIndex !== undefined && fields[dcaIndex]) {
      const attempts = parseInt(fields[dcaIndex], 10);
      if (!isNaN(attempts) && attempts >= 0) {
        check.downConfirmationAttempts = attempts;
      }
    }
    
    // Cache Control No Cache
    const ccncIndex = columnMap.get('cache_control_no_cache');
    if (ccncIndex !== undefined && fields[ccncIndex]) {
      const value = fields[ccncIndex].toLowerCase();
      check.cacheControlNoCache = value === 'true' || value === 'yes' || value === '1';
    }
    
    // Request Headers (JSON format)
    const headersIndex = columnMap.get('request_headers');
    if (headersIndex !== undefined && fields[headersIndex]) {
      try {
        const headers = JSON.parse(fields[headersIndex]);
        if (typeof headers === 'object' && headers !== null) {
          check.requestHeaders = headers;
        }
      } catch {
        // Invalid JSON, skip
      }
    }
    
    // Request Body
    const bodyIndex = columnMap.get('request_body');
    if (bodyIndex !== undefined && fields[bodyIndex]) {
      check.requestBody = fields[bodyIndex];
    }
    
    // Response Validation - Contains Text
    const containsTextIndex = columnMap.get('response_contains_text');
    if (containsTextIndex !== undefined && fields[containsTextIndex]) {
      const texts = fields[containsTextIndex].split('|').map(s => s.trim()).filter(Boolean);
      if (texts.length > 0) {
        check.responseValidation = { ...check.responseValidation, containsText: texts };
      }
    }
    
    // Response Validation - JSON Path
    const jsonPathIndex = columnMap.get('response_json_path');
    if (jsonPathIndex !== undefined && fields[jsonPathIndex]) {
      check.responseValidation = { ...check.responseValidation, jsonPath: fields[jsonPathIndex] };
    }
    
    // Response Validation - Expected Value
    const expectedValueIndex = columnMap.get('response_expected_value');
    if (expectedValueIndex !== undefined && fields[expectedValueIndex]) {
      try {
        check.responseValidation = { ...check.responseValidation, expectedValue: JSON.parse(fields[expectedValueIndex]) };
      } catch {
        // Not valid JSON, use as string
        check.responseValidation = { ...check.responseValidation, expectedValue: fields[expectedValueIndex] };
      }
    }

    // Redirect Validation - Expected Target
    // Don't auto-prepend a protocol: "contains" matching is commonly used with
    // raw slugs (e.g. token-signed redirect destinations) where adding https://
    // would prevent the match.
    const redirectTargetIndex = columnMap.get('redirect_expected_target');
    if (redirectTargetIndex !== undefined && fields[redirectTargetIndex]) {
      check.redirectValidation = {
        expectedTarget: fields[redirectTargetIndex],
        matchMode: 'contains',
      };
    }

    // Redirect Validation - Match Mode
    const redirectMatchModeIndex = columnMap.get('redirect_match_mode') ?? columnMap.get('match_mode');
    if (redirectMatchModeIndex !== undefined && fields[redirectMatchModeIndex]) {
      const mode = fields[redirectMatchModeIndex].toLowerCase();
      if (mode === 'exact' || mode === 'contains') {
        check.redirectValidation = {
          expectedTarget: check.redirectValidation?.expectedTarget || '',
          matchMode: mode,
        };
      }
    }

    checks.push(check);
  }

  return { checks, leftOut };
}

/** The name a check gets when none was given: its host without "www." */
export function nameFromUrl(url: string): string {
  try {
    const hostname = new URL(url).hostname;
    return hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** What "Download template" gives. The tests read every one of them back. */
export const TEMPLATE_BY_TYPE: Record<CheckType, string> = {
  website:
    'name,url,expected_status_codes,check_frequency,response_contains_text\n' +
    'My Site,https://example.com,200,5,\n' +
    'Blog,https://blog.example.com,200;301,15,Welcome\n',
  rest_endpoint:
    'name,url,http_method,expected_status_codes,check_frequency,request_headers,request_body,response_json_path,response_expected_value\n' +
    'Health,https://api.example.com/health,GET,200,5,,,$.status,"ok"\n' +
    'Create User,https://api.example.com/users,POST,201;200,15,"{""Authorization"":""Bearer TOKEN""}","{""name"":""test""}",,\n',
  redirect:
    'name,url,redirect_expected_target,redirect_match_mode,expected_status_codes,check_frequency\n' +
    'Radio Christmas,https://streaming.radiochristmas.co.uk/RadioChristmas,radioxmaslive.radioca.st/stream,contains,302,5\n' +
    'The 90s,https://streaming.radiochristmas.co.uk/The90sBiggestAnthems,7k1xgurghg0uv,contains,302,5\n' +
    'Old Domain,https://old.example.com,https://new.example.com,exact,301;302,30\n',
  tcp:
    'name,url,check_frequency\n' +
    'Database,db.example.com:5432,5\n' +
    'Redis,redis.example.com:6379,5\n',
  udp:
    'name,url,check_frequency\n' +
    'DNS,dns.example.com:53,15\n',
  ping:
    'name,url,check_frequency\n' +
    'Server,server.example.com,5\n' +
    'Google DNS,8.8.8.8,5\n',
  websocket:
    'name,url,check_frequency\n' +
    'Realtime Feed,wss://ws.example.com/feed,10\n',
};
