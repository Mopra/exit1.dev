import { functions } from '../firebase';
import { httpsCallable } from '../lib/callable';
import type { AccountReport, AccountReportRequest, AccountReportResponse } from './account-report';

/** Everything the Reports page needs about the account's history. Throws when it fails. */
export async function fetchAccountReport(request: AccountReportRequest): Promise<AccountReport> {
  const call = httpsCallable<AccountReportRequest, AccountReportResponse>(functions, 'getAccountReport');
  const report = (await call(request)).data?.data;
  if (!report) throw new Error('The report came back empty.');
  return report;
}
