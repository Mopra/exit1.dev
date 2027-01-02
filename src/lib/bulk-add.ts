import type { AddWebsiteRequest } from '../api/types';
import { addressKey } from './uptimerobot-import.ts';

/**
 * Adding many checks: small calls one after another, so progress is real and a
 * call that fails takes only its own rows with it. Shared by Bulk Import and
 * onboarding. The caller passes in `send` (apiClient.bulkAddChecks).
 */

/** bulkAddChecks allows 300 calls in 10 minutes, sized for calls of 10. */
export const BULK_ADD_BATCH_SIZE = 10;

export interface BulkAddResult {
  id?: string;
  url: string;
  name?: string;
  success: boolean;
  error?: string;
  /** The call got no answer, so the check may be there all the same. */
  noAnswer?: boolean;
}

/** Codes the client gives when our handler never answered. A refusal has another code. */
const NO_ANSWER_CODES = new Set(['internal', 'deadline-exceeded', 'unavailable', 'unknown', 'cancelled']);

export type SendBatch = (batch: AddWebsiteRequest[]) => Promise<{
  success: boolean;
  data?: { results?: BulkAddResult[] } | null;
  error?: string;
  code?: string;
}>;

/** One call, one result per row. Never throws: a failed call becomes failed rows. */
export async function sendRows(batch: AddWebsiteRequest[], send: SendBatch): Promise<BulkAddResult[]> {
  const allFailed = (error: string, noAnswer: boolean) =>
    batch.map(({ url, name }): BulkAddResult => ({ url, name, success: false, error, ...(noAnswer ? { noAnswer } : {}) }));
  try {
    const answer = await send(batch);
    return answer.success && answer.data?.results
      ? answer.data.results.map(({ id, url, name, success, error, noAnswer }) =>
        ({ id, url, name, success, error, ...(noAnswer ? { noAnswer } : {}) }))
      : allFailed(answer.error || 'Bulk import failed', NO_ANSWER_CODES.has(answer.code?.replace('functions/', '') ?? ''));
  } catch (error) {
    return allFailed(error instanceof Error ? error.message : 'Unknown error', true);
  }
}

/** One result per item, in order. */
export async function addInBatches(
  items: AddWebsiteRequest[],
  send: SendBatch,
  onProgress?: (results: BulkAddResult[], done: number) => void,
): Promise<BulkAddResult[]> {
  const results: BulkAddResult[] = [];
  for (let start = 0; start < items.length; start += BULK_ADD_BATCH_SIZE) {
    const batch = items.slice(start, start + BULK_ADD_BATCH_SIZE);
    results.push(...await sendRows(batch, send));
    onProgress?.([...results], Math.min(start + batch.length, items.length));
  }
  return results;
}

/**
 * A call whose reply got lost may have added its sites. When they are sent again
 * the server says they exist, and then they were added, not refused.
 * `waiting` holds the addresses without an answer, and is kept between tries.
 */
export function settleLostReplies(results: BulkAddResult[], waiting: Set<string>): BulkAddResult[] {
  return results.map((result) => {
    const key = addressKey(result.url);
    if (result.noAnswer) {
      waiting.add(key);
      return { ...result, error: 'We got no answer. Try again, nothing is added twice.' };
    }
    // Any other refusal says nothing about the first try, so the address stays remembered.
    const wasAdded = waiting.has(key) && /already exists/i.test(result.error ?? '');
    if (wasAdded || result.success) waiting.delete(key);
    return wasAdded ? { url: result.url, name: result.name, success: true } : result;
  });
}
