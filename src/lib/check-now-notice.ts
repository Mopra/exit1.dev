import type { ManualCheckResult } from '../api/types';

/**
 * What to say after "Check now" when the row alone does not tell it. A failed
 * try does not change the status until the schedule has confirmed it, so
 * without a word it looks as if the check passed.
 */
export function checkNowNotice(result: ManualCheckResult): { title: string; description?: string } | null {
  const description = result.error;
  if (result.confirming) {
    return { title: 'This try failed. We are checking again before we call it down.', description };
  }
  if (!result.error) return null;
  // The server sets `confirming` on every failed try. Without it, the try never ran.
  return { title: result.confirming === false ? 'This try failed.' : 'We could not run this check.', description };
}
