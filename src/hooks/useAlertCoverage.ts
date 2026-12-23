import { useEffect, useMemo, useState } from 'react';
import { collection, doc, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../firebase';
import { NEW_CHECK, type GateSettings } from '../lib/notification-shared';
import {
  channelsForCheck,
  silentCheckIds,
  type CheckChannels,
  type CoverageSources,
  type TextGateSettings,
} from '../../functions/src/check-coverage';
import { getGlobalRecipients } from '../../functions/src/email-gate';
import type { Website } from '../types';

/**
 * Which running checks can go down without anyone being told?
 *
 * Answered per check, with the same function the alert sweep uses. It used to be
 * answered per account: one covered check hid every uncovered one, and a paying
 * customer's site was down for 11 days that way.
 */
export interface AlertCoverage {
  /** False until every source has reported, so no warning can flash. */
  ready: boolean;
  /** Running checks with no channel for Down. */
  silentIds: Set<string>;
  /** Running checks that can go down at all (domain-only checks cannot). */
  watchedCount: number;
  /** What a check created right now would get. */
  newCheck: CheckChannels;
  /** Account-wide email recipients, for saying where the mail goes. */
  emailRecipients: string[];
}

export function useAlertCoverage(
  userId: string | null | undefined,
  checks: Website[],
  /** Pass `smsAlerts` from usePlan(): a configured doc on a tier without SMS sends nothing. */
  smsAllowed: boolean,
): AlertCoverage {
  // undefined = not reported yet, null = no document.
  const [email, setEmail] = useState<GateSettings | null | undefined>(undefined);
  const [sms, setSms] = useState<TextGateSettings | null | undefined>(undefined);
  const [webhooks, setWebhooks] = useState<CoverageSources['webhooks'] | undefined>(undefined);

  useEffect(() => {
    setEmail(undefined);
    setSms(undefined);
    setWebhooks(undefined);
    if (!userId) return;

    // Fail CLOSED on a read error: an unreadable settings document is reported as
    // "no coverage" (so the warning shows), and it still counts as reported, so a
    // permissions blip cannot hide the warning forever.
    const unsubEmail = onSnapshot(
      doc(db, 'emailSettings', userId),
      (snap) => setEmail(snap.exists() ? (snap.data() as GateSettings) : null),
      () => setEmail(null),
    );
    const unsubSms = onSnapshot(
      doc(db, 'smsSettings', userId),
      (snap) => setSms(snap.exists() ? (snap.data() as TextGateSettings) : null),
      () => setSms(null),
    );
    const unsubHooks = onSnapshot(
      query(
        collection(db, 'webhooks'),
        where('userId', '==', userId),
        where('enabled', '==', true),
      ),
      (snap) => setWebhooks(snap.docs.map((d) => d.data() as CoverageSources['webhooks'][number])),
      () => setWebhooks([]),
    );

    return () => {
      unsubEmail();
      unsubSms();
      unsubHooks();
    };
  }, [userId]);

  // The live stream rebuilds `checks` on every status tick. Coverage only depends
  // on id, folder, type and disabled, so key the memo on a projection of those and
  // let the ticks fall through without re-running the gate for every check.
  const shape = useMemo(
    () => checks.map((c) => `${c.id}|${c.folder ?? ''}|${c.type ?? ''}|${c.disabled ? 1 : 0}`).join('\n'),
    [checks],
  );
  const stableChecks = useMemo(
    () => checks.map((c) => ({
      id: c.id, folder: c.folder?.trim() || null, type: c.type, disabled: c.disabled === true,
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shape],
  );

  return useMemo<AlertCoverage>(() => {
    const sources: CoverageSources = { email, sms, smsAllowed, webhooks: webhooks ?? [] };
    return {
      ready: Boolean(userId) && email !== undefined && sms !== undefined && webhooks !== undefined,
      silentIds: new Set(silentCheckIds(stableChecks, sources)),
      watchedCount: stableChecks.filter((c) => !c.disabled && c.type !== 'domain').length,
      newCheck: channelsForCheck(NEW_CHECK, sources),
      emailRecipients: getGlobalRecipients(email ?? {}).map((r) => r.trim()).filter(Boolean),
    };
  }, [stableChecks, email, sms, webhooks, smsAllowed, userId]);
}
