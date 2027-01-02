import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiClient } from '../api/client';
import type { CheckHistory } from '../api/types';
import { cacheLogDetails, getCachedLogDetails, shareRequest } from '../lib/logs-cache';
import { toLogEntry } from '../lib/logs-entry';
import type { LogEntry } from '../types/log-entry';

interface LogDetails {
  /** The row with every column once it is loaded, and the table's row until then. */
  entry: LogEntry | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/**
 * The full details of one row on the Logs page. The table holds only the columns
 * it shows; the rest is read when the row is opened and then kept in memory.
 * Manual entries are complete already.
 */
export function useLogDetails(row: LogEntry | null, isOpen: boolean): LogDetails {
  const [loaded, setLoaded] = useState<CheckHistory | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);

  const websiteId = row?.websiteId;
  const id = row?.id;
  const timestamp = row?.timestamp;
  const isComplete = !row || !!row.isManual;

  useEffect(() => {
    if (!isOpen || isComplete || !websiteId || !id || timestamp === undefined) return;
    if (getCachedLogDetails(websiteId, id)) return;

    let isActive = true;
    setFailure(null);
    void shareRequest(`details|${websiteId}|${id}`, () => apiClient.getCheckHistoryEntry(websiteId, id, timestamp))
      .then((response) => {
        if (response.success && response.data) cacheLogDetails(websiteId, response.data);
        if (!isActive) return;
        if (response.success && response.data) setLoaded(response.data);
        else setFailure({ id, message: response.error || 'Failed to load the details' });
      });
    return () => { isActive = false; };
  }, [isOpen, isComplete, websiteId, id, timestamp, attempt]);

  const retry = useCallback(() => setAttempt((count) => count + 1), []);

  const full = !row || isComplete ? undefined
    : loaded?.id === row.id ? loaded : getCachedLogDetails(row.websiteId, row.id);
  const fullEntry = useMemo(
    () => row && full
      ? toLogEntry(full, { id: row.websiteId, name: row.websiteName, url: row.websiteUrl, timezone: row.timezone })
      : null,
    [row, full],
  );

  if (!row || isComplete) return { entry: row, loading: false, error: null, retry };
  if (fullEntry) return { entry: fullEntry, loading: false, error: null, retry };
  const error = failure?.id === row.id ? failure.message : null;
  return { entry: row, loading: !error, error, retry };
}
