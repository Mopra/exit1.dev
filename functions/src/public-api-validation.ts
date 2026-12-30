// Input validation for the public API: pure checks on client-supplied values.
// No Firestore, no HTTP: each function takes a value and returns a verdict.
import { JSON_PATH_OPERATORS, parseJsonPath, type JsonPathOperator } from "./json-path";

// A bad client-supplied parameter. The catch-all turns it into a 400, not a 500.
export class InvalidParamError extends Error {}

export function parseDateParam(dateStr: string): number {
  const isoDate = new Date(dateStr);
  if (!isNaN(isoDate.getTime())) {
    return isoDate.getTime();
  }

  const timestamp = Number(dateStr);
  if (!isNaN(timestamp) && timestamp > 0) {
    // Distinguish seconds (< 1e12) from milliseconds
    return timestamp < 1e12 ? timestamp * 1000 : timestamp;
  }

  throw new InvalidParamError(`Invalid date format: ${dateStr}. Use ISO 8601 (2023-12-21T22:30:56Z) or Unix timestamp`);
}

// --- Input sanitization helpers for write endpoints ---

const BLOCKED_REQUEST_HEADERS = new Set([
  'host', 'authorization', 'cookie', 'set-cookie',
  'x-forwarded-for', 'x-real-ip', 'proxy-authorization',
  'transfer-encoding', 'content-length',
]);
const MAX_REQUEST_HEADERS = 20;
const MAX_HEADER_VALUE_LENGTH = 2048;
const MAX_REQUEST_BODY_LENGTH = 65536; // 64KB

export function validateRequestHeaders(headers: unknown): { valid: boolean; error?: string; sanitized?: Record<string, string> } {
  if (headers === undefined || headers === null) return { valid: true, sanitized: {} };
  if (typeof headers !== 'object' || Array.isArray(headers)) {
    return { valid: false, error: 'requestHeaders must be a plain object' };
  }
  const entries = Object.entries(headers as Record<string, unknown>);
  if (entries.length > MAX_REQUEST_HEADERS) {
    return { valid: false, error: `requestHeaders cannot have more than ${MAX_REQUEST_HEADERS} entries` };
  }
  const sanitized: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || typeof value !== 'string') {
      return { valid: false, error: 'requestHeaders keys and values must be strings' };
    }
    if (BLOCKED_REQUEST_HEADERS.has(key.toLowerCase())) {
      return { valid: false, error: `Header "${key}" is not allowed` };
    }
    if (value.length > MAX_HEADER_VALUE_LENGTH) {
      return { valid: false, error: `Header value for "${key}" exceeds max length (${MAX_HEADER_VALUE_LENGTH})` };
    }
    sanitized[key] = value;
  }
  return { valid: true, sanitized };
}

const MAX_JSON_ASSERTIONS = 20;
const NUMERIC_JSON_OPERATORS = new Set(['greater_than', 'greater_or_equal', 'less_than', 'less_or_equal']);

const isNumeric = (v: unknown): boolean =>
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v.trim())));

function validateExpectedValue(ev: unknown, field: string): string | null {
  if (typeof ev === 'string' && ev.length > 1000) {
    return `${field} string exceeds max length (1000 chars)`;
  }
  if (typeof ev === 'object' && ev !== null && JSON.stringify(ev).length > 2000) {
    return `${field} object is too large`;
  }
  return null;
}

export function validateResponseValidation(rv: unknown): { valid: boolean; error?: string; sanitized?: Record<string, unknown> } {
  if (rv === undefined || rv === null) return { valid: true, sanitized: {} };
  if (typeof rv !== 'object' || Array.isArray(rv)) {
    return { valid: false, error: 'responseValidation must be a plain object' };
  }
  const obj = rv as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};
  if (obj.containsText !== undefined) {
    if (!Array.isArray(obj.containsText) || !obj.containsText.every((v: unknown) => typeof v === 'string')) {
      return { valid: false, error: 'responseValidation.containsText must be an array of strings' };
    }
    if (obj.containsText.length > 10) {
      return { valid: false, error: 'responseValidation.containsText: max 10 entries' };
    }
    sanitized.containsText = obj.containsText;
  }
  if (obj.jsonPath !== undefined) {
    if (typeof obj.jsonPath !== 'string' || obj.jsonPath.length > 500) {
      return { valid: false, error: 'responseValidation.jsonPath must be a string (max 500 chars)' };
    }
    sanitized.jsonPath = obj.jsonPath;
  }
  if (obj.expectedValue !== undefined) {
    const evError = validateExpectedValue(obj.expectedValue, 'responseValidation.expectedValue');
    if (evError) return { valid: false, error: evError };
    sanitized.expectedValue = obj.expectedValue;
  }
  if (obj.jsonPathOperator !== undefined) {
    if (typeof obj.jsonPathOperator !== 'string' || !JSON_PATH_OPERATORS.includes(obj.jsonPathOperator as JsonPathOperator)) {
      return { valid: false, error: `responseValidation.jsonPathOperator must be one of: ${JSON_PATH_OPERATORS.join(', ')}` };
    }
    sanitized.jsonPathOperator = obj.jsonPathOperator;
  }
  for (const key of ['containsTextMode', 'jsonAssertionsMode'] as const) {
    if (obj[key] !== undefined) {
      if (obj[key] !== 'all' && obj[key] !== 'any') {
        return { valid: false, error: `responseValidation.${key} must be "all" or "any"` };
      }
      sanitized[key] = obj[key];
    }
  }
  if (obj.notContainsText !== undefined) {
    if (!Array.isArray(obj.notContainsText) || !obj.notContainsText.every((v: unknown) => typeof v === 'string')) {
      return { valid: false, error: 'responseValidation.notContainsText must be an array of strings' };
    }
    if (obj.notContainsText.length > 10) {
      return { valid: false, error: 'responseValidation.notContainsText: max 10 entries' };
    }
    sanitized.notContainsText = obj.notContainsText;
  }
  if (obj.jsonAssertions !== undefined) {
    if (!Array.isArray(obj.jsonAssertions)) {
      return { valid: false, error: 'responseValidation.jsonAssertions must be an array' };
    }
    if (obj.jsonAssertions.length > MAX_JSON_ASSERTIONS) {
      return { valid: false, error: `responseValidation.jsonAssertions: max ${MAX_JSON_ASSERTIONS} entries` };
    }
    const assertions: Record<string, unknown>[] = [];
    for (let i = 0; i < obj.jsonAssertions.length; i++) {
      const a = obj.jsonAssertions[i] as Record<string, unknown>;
      const at = `responseValidation.jsonAssertions[${i}]`;
      if (typeof a !== 'object' || a === null || Array.isArray(a)) {
        return { valid: false, error: `${at} must be an object` };
      }
      if (typeof a.path !== 'string' || a.path.trim() === '' || a.path.length > 500) {
        return { valid: false, error: `${at}.path must be a non-empty string (max 500 chars)` };
      }
      if (parseJsonPath(a.path) === null) {
        return { valid: false, error: `${at}.path is not a supported JSONPath (dot paths, [0] indices and ['key'] only)` };
      }
      const operator = a.operator ?? 'equals';
      if (typeof operator !== 'string' || !JSON_PATH_OPERATORS.includes(operator as JsonPathOperator)) {
        return { valid: false, error: `${at}.operator must be one of: ${JSON_PATH_OPERATORS.join(', ')}` };
      }
      const assertion: Record<string, unknown> = { path: a.path, operator };
      if (operator !== 'exists') {
        if (a.expectedValue === undefined) {
          return { valid: false, error: `${at}.expectedValue is required for operator ${operator}` };
        }
        const evError = validateExpectedValue(a.expectedValue, `${at}.expectedValue`);
        if (evError) return { valid: false, error: evError };
        if (NUMERIC_JSON_OPERATORS.has(operator) && !isNumeric(a.expectedValue)) {
          return { valid: false, error: `${at}.expectedValue must be a number for operator ${operator}` };
        }
        assertion.expectedValue = a.expectedValue;
      }
      assertions.push(assertion);
    }
    sanitized.jsonAssertions = assertions;
  }
  return { valid: true, sanitized };
}

export function validateRequestBody(body: unknown): { valid: boolean; error?: string } {
  if (body === undefined || body === null || body === '') return { valid: true };
  if (typeof body !== 'string') return { valid: false, error: 'requestBody must be a string' };
  if (body.length > MAX_REQUEST_BODY_LENGTH) {
    return { valid: false, error: `requestBody exceeds max length (${MAX_REQUEST_BODY_LENGTH} chars)` };
  }
  return { valid: true };
}

const CHECK_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const MAX_EXPECTED_STATUS_CODES = 50;
const MAX_TIMEZONE_LENGTH = 64;

// These land in the check doc the VPS runner loads, so the type is checked
// here for every check type, not only for rest_endpoint.
export function validateHttpMethod(method: unknown): string | null {
  if (method === undefined) return null;
  if (typeof method !== 'string' || !CHECK_HTTP_METHODS.includes(method)) {
    return `httpMethod must be one of: ${CHECK_HTTP_METHODS.join(', ')}`;
  }
  return null;
}

export function validateTimezone(tz: unknown): string | null {
  if (tz === undefined || tz === null || tz === '') return null;
  if (typeof tz !== 'string' || tz.length > MAX_TIMEZONE_LENGTH) {
    return 'timezone must be an IANA time zone name like "Europe/Copenhagen"';
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return 'timezone must be an IANA time zone name like "Europe/Copenhagen"';
  }
  return null;
}

export function validateExpectedStatusCodes(codes: unknown): { valid: boolean; error?: string } {
  if (codes === undefined || codes === null) return { valid: true };
  if (!Array.isArray(codes)) return { valid: false, error: 'expectedStatusCodes must be an array' };
  if (codes.length > MAX_EXPECTED_STATUS_CODES) {
    return { valid: false, error: `expectedStatusCodes may hold at most ${MAX_EXPECTED_STATUS_CODES} codes` };
  }
  for (const code of codes) {
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 100 || code > 599) {
      return { valid: false, error: 'expectedStatusCodes must contain integers between 100 and 599' };
    }
  }
  return { valid: true };
}

// --- Firestore doc ID validation ---
const VALID_DOC_ID = /^[a-zA-Z0-9_-]{1,128}$/;
export function isValidDocId(id: string): boolean {
  return VALID_DOC_ID.test(id);
}
