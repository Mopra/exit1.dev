import type { AddWebsiteRequest } from '../api/types';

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
}

type SendBatch = (batch: AddWebsiteRequest[]) => Promise<{
  success: boolean;
  data?: { results?: BulkAddResult[] } | null;
  error?: string;
}>;

/** One result per item, in order. Never throws: a failed call becomes failed rows. */
export async function addInBatches(
  items: AddWebsiteRequest[],
  send: SendBatch,
  onProgress?: (results: BulkAddResult[], done: number) => void,
): Promise<BulkAddResult[]> {
  const results: BulkAddResult[] = [];
  for (let start = 0; start < items.length; start += BULK_ADD_BATCH_SIZE) {
    const batch = items.slice(start, start + BULK_ADD_BATCH_SIZE);
    const allFailed = (error: string) =>
      batch.map(({ url, name }): BulkAddResult => ({ url, name, success: false, error }));
    try {
      const answer = await send(batch);
      results.push(...(answer.success && answer.data?.results
        ? answer.data.results.map(({ id, url, name, success, error }) => ({ id, url, name, success, error }))
        : allFailed(answer.error || 'Bulk import failed')));
    } catch (error) {
      results.push(...allFailed(error instanceof Error ? error.message : 'Unknown error'));
    }
    onProgress?.([...results], Math.min(start + batch.length, items.length));
  }
  return results;
}
