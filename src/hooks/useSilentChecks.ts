import { useCallback, useMemo, useState } from 'react';
import { useUser } from '@clerk/clerk-react';
import { doc, getDoc } from 'firebase/firestore';
import { toast } from 'sonner';
import { db, functions } from '../firebase';
import { useAccount } from '../AccountProvider';
import { httpsCallable } from '../lib/callable';
import { DEFAULT_NOTIFICATION_EVENTS, type GateSettings } from '../lib/notification-shared';
import { planEmailAlertsOn } from '../../functions/src/check-coverage';
import type { GateCheck } from '../../functions/src/email-gate';
import type { Website } from '../types';
import { useAlertCoverage, type AlertCoverage } from './useAlertCoverage';
import { usePlan } from './usePlan';
import { useUserPreferences } from './useUserPreferences';

const saveEmailSettings = httpsCallable(functions, 'saveEmailSettings');
const bulkUpdateEmailPerCheck = httpsCallable(functions, 'bulkUpdateEmailPerCheck');
/** bulkUpdateEmailPerCheck drops everything past this many rows. */
const BATCH = 50;

export type TurnOnTarget = GateCheck & { down?: boolean };

export interface SilentChecks extends AlertCoverage {
  /** Silent checks the user has not said "leave off" to. These get the warning. */
  warnIds: Set<string>;
  /** Where "turn on email" would send, for the button and the toast. */
  emailTo: string;
  /** Set when mail is paused because the saved address bounced. Turning email on would not help. */
  bouncedTo: string;
  /** False for viewers of a team account. */
  canTurnOn: boolean;
  turningOn: boolean;
  /** Turn email on for these checks only. `down` marks one that is down already. Resolves false (after a toast) when it failed. */
  turnOnEmail: (targets: TurnOnTarget[]) => Promise<boolean>;
  leaveOff: (checkIds: string[]) => void;
}

/** Alert coverage plus the two things to do about it: turn email on, or leave it off. */
export function useSilentChecks(checks: Website[]): SilentChecks {
  const { accountId, actorUid, canWrite } = useAccount();
  const { user } = useUser();
  const { smsAlerts, isLoading: planLoading } = usePlan();
  const coverage = useAlertCoverage(accountId, checks, smsAlerts);
  const { preferences, loading, setAlertsLeftOff } = useUserPreferences(actorUid);
  const [turningOn, setTurningOn] = useState(false);

  const ownEmail = user?.primaryEmailAddress?.emailAddress ?? '';
  const bouncedTo = coverage.bouncedRecipients.join(', ');
  const emailTo = coverage.emailRecipients.length > 0
    ? coverage.emailRecipients.join(', ')
    : bouncedTo ? '' : ownEmail;

  const leftOff = preferences?.alertsLeftOff;
  const warnIds = useMemo(
    () => new Set([...coverage.silentIds].filter((id) => !leftOff?.[id])),
    [coverage.silentIds, leftOff],
  );

  const turnOnEmail = useCallback(async (targets: TurnOnTarget[]) => {
    if (!accountId || targets.length === 0) return false;
    if (bouncedTo) {
      toast.error('Email is paused', {
        description: `Mail to ${bouncedTo} came back. Fix the address on the Emails page first.`,
      });
      return false;
    }
    setTurningOn(true);
    try {
      // Read fresh, never from the listener: a failed listener looks like "no
      // settings", and saving on top of that would replace the saved addresses.
      const snap = await getDoc(doc(db, 'emailSettings', accountId));
      const settings = snap.exists() ? (snap.data() as GateSettings) : null;
      const ids = new Set(targets.map((t) => t.id));
      const plan = planEmailAlertsOn(settings, targets, {
        fallbackRecipient: ownEmail,
        defaultEvents: DEFAULT_NOTIFICATION_EVENTS,
        others: checks
          .filter((c) => !ids.has(c.id))
          .map((c) => ({ id: c.id, folder: c.folder?.trim() || null })),
      });
      if (!plan) {
        toast.error('No email address to send to', { description: 'Add one on the Emails page first.' });
        return false;
      }
      if (plan.wakes.length > 0) {
        const n = plan.wakes.length;
        toast.error('Email is off for your whole account', {
          description: `Turning it on would also start mail for ${n} other ${n === 1 ? 'check' : 'checks'}. Nothing was changed. Choose what to turn on on the Emails page.`,
          duration: 10000,
        });
        return false;
      }
      // Checks first, then the account: see EmailAlertsPlan.
      for (let i = 0; i < plan.perCheck.length; i += BATCH) {
        await bulkUpdateEmailPerCheck({ updates: plan.perCheck.slice(i, i + BATCH) });
      }
      if (plan.save) await saveEmailSettings(plan.save);
      // "Leave off" ends here. Kept, it would hide the warning if this check
      // lost its alerts again. The mail is on either way, so a failure is fine.
      const wasLeftOff = targets.map((t) => t.id).filter((id) => leftOff?.[id]);
      if (wasLeftOff.length > 0) setAlertsLeftOff(wasLeftOff, false).catch(() => {});
      const to = plan.save?.recipients.join(', ') || emailTo;
      toast.success(
        targets.length === 1 ? 'Email alerts are on' : `Email alerts are on for ${targets.length} checks`,
        {
          description: [
            to && `Down alerts go to ${to}.`,
            // A mail goes out when a check goes down, not for one that is down already.
            targets.some((t) => t.down) && 'No mail is sent now for a check that is already down.',
          ].filter(Boolean).join(' ') || undefined,
        },
      );
      return true;
    } catch (error) {
      toast.error('Could not turn on email alerts', {
        description: error instanceof Error ? error.message : 'Please try again.',
      });
      return false;
    } finally {
      setTurningOn(false);
    }
  }, [accountId, checks, emailTo, ownEmail, bouncedTo, leftOff, setAlertsLeftOff]);

  const leaveOff = useCallback((checkIds: string[]) => {
    const failed = () => toast.error('Could not save that. Please try again.');
    setAlertsLeftOff(checkIds, true)
      .then(() => toast('Alerts stay off', {
        description: checkIds.length === 1
          ? 'We will not warn about this check again.'
          : `We will not warn about these ${checkIds.length} checks again.`,
        action: { label: 'Undo', onClick: () => { setAlertsLeftOff(checkIds, false).catch(failed); } },
      }))
      .catch(failed);
  }, [setAlertsLeftOff]);

  return {
    ...coverage,
    // Until the plan is known, someone on SMS only would look uncovered.
    ready: coverage.ready && !loading && (smsAlerts || !planLoading),
    warnIds,
    emailTo,
    bouncedTo,
    canTurnOn: canWrite,
    turningOn,
    turnOnEmail,
    leaveOff,
  };
}
