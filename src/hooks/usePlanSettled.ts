import { useEffect, useState } from 'react';
import { usePlan } from './usePlan';

/** A new account's free week is stored by a webhook, a moment after sign-up. */
const MAX_WAIT_MS = 4000;

/**
 * Whether the plan is known well enough to make a check nobody is looking at, as
 * the one from a marketing link. Right after sign-up the account looks like Free.
 * An account that stays on Free is settled when the wait is over.
 */
export function usePlanSettled(): boolean {
  const { isLoading, paid, reverseTrial } = usePlan();
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), MAX_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  return waited || (!isLoading && (paid || reverseTrial.hadTrial));
}
