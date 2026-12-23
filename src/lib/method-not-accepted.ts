// When a site is up but refuses the request method the check uses. Pure: no
// React, no Firestore, no network. It only explains; status is decided elsewhere.
import type { Website } from '../types';

type MethodCheck = Pick<
  Website,
  'type' | 'status' | 'lastStatusCode' | 'httpMethod' | 'requestBody' | 'expectedStatusCodes' | 'disabled' | 'maintenanceMode'
>;

export interface MethodNotAccepted {
  method: string;
  statusCode: 405 | 501;
  /** False when the check sends a body, so the method looks chosen on purpose. */
  offerGet: boolean;
  title: string;
  advice: string;
}

const BODY_METHODS = ['POST', 'PUT', 'PATCH'];

/**
 * Why a running check is down with 405 or 501 when its method is not GET, or
 * null when that is not what is wrong.
 */
export function methodNotAccepted(check: MethodCheck): MethodNotAccepted | null {
  const type = check.type ?? 'website';
  const isPage = type === 'website' || type === 'redirect';
  const isApi = type === 'rest_endpoint' || type === 'rest' || type === 'api' || type === 'llm';
  if (!isPage && !isApi) return null;
  if (check.disabled || check.maintenanceMode || check.status !== 'offline') return null;

  const statusCode = check.lastStatusCode;
  if (statusCode !== 405 && statusCode !== 501) return null;
  // The code itself is fine for this check, so something else made it down.
  if (check.expectedStatusCodes?.includes(statusCode)) return null;

  const method = (check.httpMethod ?? (type === 'llm' ? 'POST' : 'GET')).toUpperCase();
  if (method === 'GET') return null;

  const sendsBody = type === 'llm' || (BODY_METHODS.includes(method) && Boolean(check.requestBody?.trim()));
  return {
    method,
    statusCode,
    offerGet: !sendsBody,
    title: `This ${isPage ? 'page' : 'address'} does not accept ${method}.`,
    advice: sendsBody
      ? `The check sends data with ${method}, so look at the address first.`
      : isPage
        ? 'A normal visit uses GET.'
        : `If you did not pick ${method} on purpose, use GET.`,
  };
}
