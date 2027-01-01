import type { ResponseValidation, Website } from '../types';
import { getDefaultExpectedStatusCodes, getDefaultHttpMethod } from './check-defaults.ts';

/**
 * Does this check type send an HTTP request? Those types carry a method,
 * expected status codes, headers, a body and a response validation.
 *
 * The one list, for the form and for the page that saves what the form sends.
 * Two lists drifted apart once: the page missed `llm`, and every save of an LLM
 * check wiped its request settings.
 */
export const isHttpCheckType = (type: Website['type']): boolean =>
  type === 'website' || type === 'rest_endpoint' || type === 'llm' || type === 'redirect';

/**
 * May the check follow redirects? Not a redirect check: it judges the redirect
 * itself (301 to 308). Following it would judge the page behind it, and a 200 there
 * counts as down.
 */
export const canFollowRedirects = (type: Website['type']): boolean =>
  isHttpCheckType(type) && type !== 'redirect';

export interface HttpCheckSettings {
  httpMethod?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  expectedStatusCodes?: number[];
  requestHeaders?: { [key: string]: string };
  requestBody?: string;
  responseValidation?: ResponseValidation;
  cacheControlNoCache?: boolean;
  ignoreSslErrors?: boolean;
  maxRedirects?: number | null;
}

/** The request settings to save for a check, with defaults. Empty for a type that sends no HTTP request. */
export const httpCheckSettings = (data: HttpCheckSettings & { type: Website['type'] }): HttpCheckSettings => {
  if (!isHttpCheckType(data.type)) return {};
  return {
    httpMethod: data.httpMethod || getDefaultHttpMethod(data.type),
    expectedStatusCodes: data.expectedStatusCodes || getDefaultExpectedStatusCodes(data.type),
    requestHeaders: data.requestHeaders || {},
    requestBody: data.requestBody || '',
    responseValidation: data.responseValidation || {},
    cacheControlNoCache: data.cacheControlNoCache === true,
    ignoreSslErrors: data.ignoreSslErrors === true,
    // A redirect check always sends 0, which also clears a number left from another type.
    ...(!canFollowRedirects(data.type)
      ? { maxRedirects: 0 }
      : data.maxRedirects != null ? { maxRedirects: data.maxRedirects } : {}),
  };
};
