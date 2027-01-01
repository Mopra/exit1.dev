import { functions } from '../firebase';
import { httpsCallable } from '../lib/callable';
import type { AccountReport, AccountReportRequest, AccountReportResponse } from './account-report';

/** Everything the Reports page needs about the account's history. Throws when it fails. */
export async function fetchAccountReport(request: AccountReportRequest): Promise<AccountReport> {
  const call = httpsCallable<AccountReportRequest, AccountReportResponse>(functions, 'getAccountReport');
  const report = (await call(request)).data?.data;
  if (!report) throw new Error('The report came back empty.');
  return withoutSecondRound(report);
}

/**
 * The server already sends causes, speed and false alarms, but no card shows
 * them yet. Without this, half of them would leak into the texts. Remove this
 * function, and its one call above, together with the cards that show them.
 */
function withoutSecondRound(report: AccountReport): AccountReport {
  const { factsThroughMs: _facts, ...rest } = report;
  const checks: AccountReport['checks'] = {};
  for (const [id, { spans, truncatedBefore }] of Object.entries(report.checks)) {
    checks[id] = truncatedBefore === undefined ? { spans } : { spans, truncatedBefore };
  }
  return { ...rest, checks };
}
