import { useCallback, useEffect, useRef, useState } from 'react';
import { httpsCallable } from '@/lib/callable';
import { functions } from '../firebase';
import { useAuthReady } from '../AuthReadyProvider';

/** Same shape as SharedCheck in functions/src/folder-access.ts. */
export interface SharedCheck {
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

const POLL_MS = 60_000;

/** The checks shared with the signed-in person. Asks once a minute, and not at all while the tab is hidden. */
export function useSharedChecks() {
  const authReady = useAuthReady();
  const [accounts, setAccounts] = useState<SharedAccount[] | null>(null);
  const [error, setError] = useState(false);
  const latest = useRef(0);
  const askedAt = useRef(0);

  const refresh = useCallback(async () => {
    const call = ++latest.current;
    askedAt.current = Date.now();
    try {
      const res = await httpsCallable(functions, 'listSharedChecks')({});
      if (call !== latest.current) return;
      setAccounts((res.data as { data: { accounts: SharedAccount[] } }).data.accounts);
      setError(false);
    } catch {
      if (call === latest.current) setError(true);
    }
  }, []);

  useEffect(() => {
    if (!authReady) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const wait = Math.max(0, askedAt.current + POLL_MS - Date.now());
      timer = setTimeout(() => {
        void refresh();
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

  return { accounts, error, refresh };
}

/** Seven days of one shared check, by the hour. */
export async function fetchSharedHistory(checkId: string): Promise<SharedHistoryHour[]> {
  const res = await httpsCallable(functions, 'getSharedCheckHistory')({ checkId });
  return (res.data as { data: { hours: SharedHistoryHour[] } }).data.hours;
}
