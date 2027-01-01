import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { fetchAccountReport } from '../api/get-account-report';
import { getErrorMessage, type CallableError } from '../lib/callable-error';
import { findLoaded, NO_REPORT, reportReducer, retryWaitSeconds, type LoadedReport, type ReportNeed } from '../lib/report-request';

interface AccountReportResult {
  /** The newest answer that covers the wanted history, or null. */
  find: (need: ReportNeed) => LoadedReport | null;
  /** Days of history the account's plan keeps. Null until the first answer. */
  planDays: number | null;
  loading: boolean;
  /** Set while the page waits to ask again, because the server was asked too often. */
  waitSeconds: number | null;
  error: string | null;
  retry: () => void;
}

/**
 * The account's history for the Reports page. Calls the server only when the
 * answers it has don't cover `wanted`, and ignores answers to older questions.
 * `wanted` may depend on the planDays this hook returns: short first, then long.
 */
export function useAccountReport(timeZone: string, wantedFor: (planDays: number | null) => ReportNeed): AccountReportResult {
  const [state, dispatch] = useReducer(reportReducer, NO_REPORT);
  const [attempt, setAttempt] = useState(0);
  const lastId = useRef(0);
  const planDays = state.loaded.at(-1)?.report.planDays ?? null;

  const { history, endDay } = wantedFor(planDays);
  const covered = findLoaded(state, { history, endDay }) !== null;
  useEffect(() => {
    if (covered) {
      dispatch({ type: 'settle' });
      return;
    }
    const id = ++lastId.current;
    dispatch({ type: 'ask', id });
    const need: ReportNeed = endDay ? { history, endDay } : { history };
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (retried: boolean) => {
      try {
        const report = await fetchAccountReport({ timeZone, ...need });
        dispatch({ type: 'answer', id, loaded: { need, report, atMs: Date.now() } });
      } catch (error) {
        if (stopped) return;
        const seconds = retryWaitSeconds((error as CallableError | null)?.details?.retryAfterSeconds, retried);
        if (seconds === null) {
          dispatch({ type: 'fail', id, error: getErrorMessage(error, 'We could not load your report.') });
          return;
        }
        dispatch({ type: 'wait', id, seconds });
        timer = setTimeout(() => void load(true), seconds * 1000);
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
      document.removeEventListener('visibilitychange', loadWhenVisible);
    };
  }, [covered, history, endDay, timeZone, attempt]);

  return {
    find: useCallback((need) => findLoaded(state, need), [state]),
    planDays,
    // Nothing loaded, nothing failed: the first call goes out after this render.
    loading: state.pending !== null || (!covered && state.error === null),
    waitSeconds: state.waitSeconds,
    error: state.error,
    retry: useCallback(() => setAttempt((n) => n + 1), []),
  };
}
