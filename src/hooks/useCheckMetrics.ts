import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '../api/client';
import type { ReportMetrics } from '../api/types';
import { retryWaitSeconds, type ReportFailure } from '../lib/report-request';
import { metricsRange, type MetricsPeriod } from '../lib/report-rolling';

export interface MetricsAsk {
  checkId: string;
  period: MetricsPeriod;
  /** End of what the page counts. A later one asks again, and the old answer stays until the new one is there. */
  throughMs?: number;
}

interface Answer {
  key: string;
  metrics: ReportMetrics;
  atMs: number;
}

interface MetricsFailure extends ReportFailure {
  /** In words, whatever went wrong. */
  message: string;
}

interface CheckMetrics {
  /** The answer to this question, never to an older one. Stays while it is asked again. */
  answer: Answer | null;
  state: 'off' | 'loading' | 'ready' | 'failed';
  waitSeconds: number | null;
  error: MetricsFailure | null;
  reload: () => void;
}

/**
 * Exact figures of one monitor, from BigQuery: once per choice, and null asks
 * for nothing. Waits once when the server was asked too often.
 */
export function useCheckMetrics(ask: MetricsAsk | null): CheckMetrics {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: MetricsFailure } | null>(null);
  const [waitSeconds, setWaitSeconds] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = ask && JSON.stringify({ checkId: ask.checkId, period: ask.period });
  const throughMs = ask?.throughMs;

  useEffect(() => {
    if (!key) return;
    const { checkId, period } = JSON.parse(key) as MetricsAsk;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (retried: boolean) => {
      setWaitSeconds(null);
      const { start, end } = metricsRange(period, Date.now());
      const result = await apiClient.getReportMetrics(checkId, start, end);
      if (stopped) return;
      const seconds = retryWaitSeconds(result.retryAfterSeconds, retried);
      if (result.success && result.data) {
        setFailure(null);
        setAnswer({ key, metrics: result.data, atMs: Date.now() });
      } else if (seconds !== null) {
        setWaitSeconds(seconds);
        timer = setTimeout(() => void load(true), seconds * 1000);
      } else {
        setFailure({ key, error: { reason: result.reason ?? null, message: `${result.error ?? 'The report did not load'}.`.replace(/\.\.$/, '.') } });
      }
    };
    // A tab in the background asks when it is shown.
    const loadWhenVisible = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', loadWhenVisible);
      void load(false);
    };
    document.addEventListener('visibilitychange', loadWhenVisible);
    loadWhenVisible();
    return () => {
      stopped = true;
      clearTimeout(timer);
      setWaitSeconds(null);
      document.removeEventListener('visibilitychange', loadWhenVisible);
    };
  }, [key, throughMs, attempt]);

  const own = answer?.key === key ? answer : null;
  const error = failure?.key === key ? failure.error : null;
  return {
    answer: own,
    state: !key ? 'off' : own ? 'ready' : error ? 'failed' : 'loading',
    waitSeconds,
    error,
    reload: useCallback(() => {
      setFailure(null);
      setAttempt((n) => n + 1);
    }, []),
  };
}
