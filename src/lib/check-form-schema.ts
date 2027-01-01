// The check form: its zod schema and the helpers that turn stored response
// validation into form rows and back. Pure: no React, no component.
// Moved out of src/components/check/CheckForm.tsx unchanged.
import * as z from 'zod';
import type { JsonPathOperator, MatchMode, ResponseValidation } from '../types';

export const JSON_PATH_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'exists',
  'greater_than',
  'greater_or_equal',
  'less_than',
  'less_or_equal',
] as const satisfies readonly JsonPathOperator[];

export const JSON_PATH_OPERATOR_LABELS: Record<JsonPathOperator, string> = {
  equals: 'equals',
  not_equals: 'not equals',
  contains: 'contains',
  exists: 'exists',
  greater_than: '>',
  greater_or_equal: '>=',
  less_than: '<',
  less_or_equal: '<=',
};

export const NUMERIC_JSON_PATH_OPERATORS: ReadonlySet<JsonPathOperator> = new Set([
  'greater_than', 'greater_or_equal', 'less_than', 'less_or_equal',
]);

export const isNumericText = (v: string) => v.trim() !== '' && Number.isFinite(Number(v.trim()));

export const EMPTY_JSON_ASSERTION = { path: '', operator: 'equals' as JsonPathOperator, expectedValue: '' };

export const formSchema = z.object({
  name: z.string().min(1, 'Display name is required'),
  url: z.string(),
  type: z.enum(['website', 'rest_endpoint', 'llm', 'tcp', 'udp', 'ping', 'websocket', 'redirect', 'dns', 'heartbeat', 'domain']),
  // Seconds. The steps come from CHECK_INTERVALS; the API can set values in between.
  checkFrequency: z.number().min(15),
  httpMethod: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional(),
  expectedStatusCodes: z.string().optional(),
  requestHeaders: z.string().optional(),
  requestBody: z.string().optional(),
  containsText: z.string().optional(),
  containsTextMode: z.enum(['all', 'any']).optional(),
  notContainsText: z.string().optional(),
  jsonAssertions: z.array(z.object({
    path: z.string(),
    operator: z.enum(JSON_PATH_OPERATORS),
    expectedValue: z.string(),
  }).superRefine((a, ctx) => {
    if (a.path.trim() && NUMERIC_JSON_PATH_OPERATORS.has(a.operator) && !isNumericText(a.expectedValue)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['expectedValue'], message: 'Enter a number' });
    }
  })).max(20).optional(),
  jsonAssertionsMode: z.enum(['all', 'any']).optional(),
  immediateRecheckEnabled: z.boolean().optional(),
  downConfirmationAttempts: z.union([z.number().min(1).max(99), z.literal('')]).optional(),
  peerConfirmDisabled: z.boolean().optional(),
  responseTimeLimit: z.union([z.number().min(1).max(30000), z.literal(''), z.undefined()]).optional(),
  cacheControlNoCache: z.boolean().optional(),
  ignoreSslErrors: z.boolean().optional(),
  redirectExpectedTarget: z.string().optional(),
  redirectMatchMode: z.enum(['contains', 'exact']).optional(),
  maxRedirects: z.union([z.number().min(0).max(10), z.literal('')]).optional(),
  pingPackets: z.union([z.number().min(1).max(5), z.literal('')]).optional(),
  checkRegionOverride: z.enum(['vps-eu-1', 'vps-us-1']).optional(),
  timezone: z.string().optional(),
  // P1 (critical) … P5 (minimal) — drives integration alert priority and hard-caps
  // every alert the check sends. Only submitted when useDefaultPriority is off.
  severity: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).optional(),
  // On (default) = no explicit severity stored; integrations use their own priority.
  useDefaultPriority: z.boolean().optional(),
  dnsRecordTypes: z.array(z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA'])).optional(),
  // Admin-only: surface this check as a public uptime landing page (exit1.dev/status).
  public: z.boolean().optional(),
  publicSlug: z.string().optional(),
});

export type CheckFormData = z.infer<typeof formSchema>;
type FormJsonAssertion = NonNullable<CheckFormData['jsonAssertions']>[number];

const expectedValueToText = (v: unknown): string =>
  v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);

// Stored validation -> form rows. The list wins over the legacy single assertion,
// matching the runner. Always at least one (empty) row so the editor is visible.
export function toFormJsonAssertions(rv: ResponseValidation | undefined): FormJsonAssertion[] {
  const stored = rv?.jsonAssertions?.length
    ? rv.jsonAssertions
    : rv?.jsonPath
      ? [{ path: rv.jsonPath, operator: rv.jsonPathOperator, expectedValue: rv.expectedValue }]
      : [];
  const rows = stored.map((a) => ({
    path: a.path,
    operator: a.operator ?? 'equals',
    expectedValue: expectedValueToText(a.expectedValue),
  }));
  return rows.length ? rows : [EMPTY_JSON_ASSERTION];
}

export const HEAD_WITH_RULES_MESSAGE =
  "A HEAD request gets no response body, so your text and JSON rules can't be checked. Use GET, or remove the rules.";

/** True when the check would send HEAD and also look for something in the body. */
export const asksBodyOfHead = (httpMethod: string | undefined, validation: ResponseValidation | undefined): boolean =>
  httpMethod === 'HEAD' && Boolean(
    validation?.containsText?.length ||
    validation?.notContainsText?.length ||
    validation?.jsonPath ||
    validation?.jsonAssertions?.length
  );

export const splitCommaList = (v: string | undefined): string[] =>
  (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

// Form -> stored validation. One assertion is written to the legacy single fields,
// so checks that never use AND/OR keep the shape every runner already understands;
// two or more go to jsonAssertions.
export function toResponseValidation(data: CheckFormData): ResponseValidation {
  const validation: ResponseValidation = {};
  const containsText = splitCommaList(data.containsText);
  if (containsText.length) {
    validation.containsText = containsText;
    if (data.containsTextMode === 'any' && containsText.length > 1) validation.containsTextMode = 'any';
  }
  const notContainsText = splitCommaList(data.notContainsText);
  if (notContainsText.length) validation.notContainsText = notContainsText;

  const assertions = (data.jsonAssertions ?? [])
    .filter((a) => a.path.trim())
    .map((a) => {
      const out: { path: string; operator: JsonPathOperator; expectedValue?: unknown } = {
        path: a.path.trim(),
        operator: a.operator,
      };
      // 'exists' ignores expectedValue; numeric operators store a real number.
      if (a.operator !== 'exists') {
        out.expectedValue = NUMERIC_JSON_PATH_OPERATORS.has(a.operator) ? Number(a.expectedValue.trim()) : a.expectedValue;
      }
      return out;
    });
  if (assertions.length === 1) {
    const [only] = assertions;
    validation.jsonPath = only.path;
    validation.jsonPathOperator = only.operator;
    if ('expectedValue' in only) validation.expectedValue = only.expectedValue;
  } else if (assertions.length > 1) {
    validation.jsonAssertions = assertions;
    validation.jsonAssertionsMode = (data.jsonAssertionsMode ?? 'all') as MatchMode;
  }
  return validation;
}
