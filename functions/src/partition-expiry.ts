import type { Table } from "@google-cloud/bigquery";
import * as logger from "firebase-functions/logger";

/**
 * The table's time partitioning with the expiry raised to retentionMs, or null
 * when nothing may change. Never shortens: a longer expiry, or none at all, keeps
 * more than asked for, and shortening it would delete rows at once.
 */
export function expiryChange(timePartitioning: unknown, retentionMs: number): Record<string, unknown> | null {
  const current = timePartitioning as { field?: string; expirationMs?: number | string } | null | undefined;
  const currentMs = Number(current?.expirationMs ?? 0);
  if (!current?.field || !(currentMs > 0) || currentMs >= retentionMs) return null;
  return { ...current, expirationMs: String(retentionMs) };
}

/**
 * Makes a live table's partitions live for at least retentionMs. The value given at
 * table creation is never applied to a table that already exists, which is how
 * check_daily_summaries kept 60 days while the code said three years. Never
 * throws: a read or an insert must not fail over it.
 */
export async function ensurePartitionExpiry(
  table: Pick<Table, "id" | "setMetadata">,
  metadata: { timePartitioning?: unknown } | null | undefined,
  retentionMs: number,
): Promise<void> {
  const partitioning = metadata?.timePartitioning as { field?: string } | undefined;
  if (!partitioning?.field) {
    logger.warn(`BigQuery table ${table.id} is not partitioned; retention relies on scheduled cleanup.`);
    return;
  }
  const timePartitioning = expiryChange(partitioning, retentionMs);
  if (!timePartitioning) return;
  try {
    await table.setMetadata({ timePartitioning });
    logger.info(`BigQuery retention updated: ${table.id} now expires after ${retentionMs / (24 * 60 * 60 * 1000)} days`);
  } catch (error) {
    logger.error(`BigQuery retention could not be set on ${table.id}; its partitions may expire too early`, {
      current: (partitioning as { expirationMs?: unknown }).expirationMs ?? null,
      wanted: retentionMs,
      error: (error as Error)?.message ?? String(error),
    });
  }
}
