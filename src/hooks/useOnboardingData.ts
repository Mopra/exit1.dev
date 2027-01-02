import { useEffect, useState } from 'react';
import { collection, doc, getDoc, getDocs, getDocsFromServer, limit, query, where } from 'firebase/firestore';
import { db } from '@/firebase';
import { coversNewChecks, type GateSettings } from '@/lib/notification-shared';
import type { CheckSpeed } from '@/lib/speed-up';

const CHECKS = 'checks';
const EMAIL_SETTINGS = 'emailSettings';

/** Query: does this user own at least one check? One read, capped at one document. */
export async function hasAnyCheck(userId: string): Promise<boolean> {
  const snap = await getDocs(query(collection(db, CHECKS), where('userId', '==', userId), limit(1)));
  return !snap.empty;
}

/**
 * Query: the user's checks with their speed. One read per check they have. From the
 * server only: without a connection `getDocs` answers from the cache, which looks
 * like a user with no checks.
 */
export async function getCheckSpeeds(userId: string): Promise<CheckSpeed[]> {
  const snap = await getDocsFromServer(query(collection(db, CHECKS), where('userId', '==', userId)));
  return snap.docs.map((d) => ({ ...(d.data() as Omit<CheckSpeed, 'id'>), id: d.id }));
}

/** Query: the user's email settings as the alert gate sees them. `null` when there is no document. */
export async function getEmailGateSettings(userId: string): Promise<GateSettings | null> {
  const snap = await getDoc(doc(db, EMAIL_SETTINGS, userId));
  return snap.exists() ? (snap.data() as GateSettings) : null;
}

/**
 * One-shot probes that let onboarding skip steps the user has already done.
 * Reads only, once per user id, no listeners. Each value is `null` while its
 * probe is still running.
 *
 * Read direct from Firestore rather than through a callable so the probes
 * finish inside the survey, before the steps could render.
 */
export function useOnboardingProbes(userId: string | null | undefined) {
  // Skip the "add your first check" step for users who already have checks
  // (returning users in force=1 preview, or users who signed up, bounced, and
  // came back after adding a check elsewhere).
  const [hasExistingChecks, setHasExistingChecks] = useState<boolean | null>(null);
  // Same idea for the alert step: someone who already put an address on the Emails
  // page does not need to be asked again.
  const [hasExistingAlertChannel, setHasExistingAlertChannel] = useState<boolean | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    (async () => {
      try {
        const found = await hasAnyCheck(userId);
        if (!cancelled) setHasExistingChecks(found);
      } catch {
        if (!cancelled) setHasExistingChecks(false);
      }
    })();
    (async () => {
      try {
        const data = await getEmailGateSettings(userId);
        // The real question, asked with the real gate: would a check created right
        // now get a down email? An earlier version tested "has an address on file",
        // which is exactly the trap this step exists to fix: 386 of 404 settings
        // documents had an address and were in 'Selected only' mode, delivering
        // nothing, and this probe skipped the alert step for every one of them.
        if (!cancelled) setHasExistingAlertChannel(coversNewChecks(data, 'website_down'));
      } catch {
        // Fail open: showing the alert step to someone who already set it up is a
        // wasted click. Skipping it for someone who has not is a silent monitor.
        if (!cancelled) setHasExistingAlertChannel(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return { hasExistingChecks, hasExistingAlertChannel };
}
