import { useCallback, useEffect, useRef, useState } from 'react';
import { httpsCallable } from '@/lib/callable';
import { functions } from '../firebase';
import { useAuthReady } from '../AuthReadyProvider';

/** Same shape as SharedCheck in functions/src/folder-access.ts. */
export interface SharedCheck {
  /** A ref made for this person, not the check id. Good for getSharedCheckHistory and nothing else. */
  id: string;
  name: string;
  url: string | null;
  folder: string;
  status: 'online' | 'offline' | 'degraded' | 'unknown' | 'disabled' | 'maintenance';
  responseTime: number | null;
  lastChecked: number | null;
  lastError: string | null;
}

export interface SharedAccount {
  accountId: string;
  ownerName: string | null;
  state: 'active' | 'paused' | 'unavailable';
  folders: string[];
  checks: SharedCheck[];
}

export interface SharedHistoryHour {
  hour: number;
  down: boolean;
  avgResponseTime: number | null;
  lastError: string | null;
}

// Every refresh reads each shared check once (Firestore cost), so the page asks
// seldom and has a Refresh button. A long list is asked for less often still.
const POLL_MS = 5 * 60_000;
const LONG_LIST = 200;
const LONG_LIST_POLL_MS = 15 * 60_000;

/** The checks shared with the signed-in person. Nothing is asked while the tab is hidden. */
export function useSharedChecks() {
  const authReady = useAuthReady();
  const [accounts, setAccounts] = useState<SharedAccount[] | null>(null);
  const [error, setError] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(0);
  const askedAt = useRef(0);
  const pollMs = useRef(POLL_MS);

  const refresh = useCallback(async () => {
    const call = ++latest.current;
    askedAt.current = Date.now();
    setRefreshing(true);
    try {
      const res = await httpsCallable(functions, 'listSharedChecks')({});
      if (call !== latest.current) return;
      const next = (res.data as { data: { accounts: SharedAccount[] } }).data.accounts;
      const total = next.reduce((sum, a) => sum + a.checks.length, 0);
      pollMs.current = total > LONG_LIST ? LONG_LIST_POLL_MS : POLL_MS;
      setAccounts(next);
      setUpdatedAt(Date.now());
      setError(false);
    } catch {
      if (call === latest.current) setError(true);
    } finally {
      if (call === latest.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!authReady) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const wait = Math.max(0, askedAt.current + pollMs.current - Date.now());
      timer = setTimeout(() => {
        // Refresh may have been pressed while this was waiting.
        if (Date.now() >= askedAt.current + pollMs.current) void refresh();
        schedule();
      }, wait);
    };

    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [authReady, refresh]);

  return { accounts, error, refresh, refreshing, updatedAt };
}

/** Seven days of one shared check, by the hour. */
export async function fetchSharedHistory(checkId: string): Promise<SharedHistoryHour[]> {
  const res = await httpsCallable(functions, 'getSharedCheckHistory')({ checkId });
  return (res.data as { data: { hours: SharedHistoryHour[] } }).data.hours;
}
