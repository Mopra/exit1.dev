/**
 * The cached answers of the Reports page in stats_cache: one per history length,
 * overwritten in place. In a file of its own because the account deletion
 * (users.ts) needs the ids without loading BigQuery.
 */
export const reportCacheId = (accountId: string, history: "short" | "long"): string => `${accountId}_report_${history}`;

export const reportCacheIds = (accountId: string): string[] =>
  [reportCacheId(accountId, "short"), reportCacheId(accountId, "long")];
