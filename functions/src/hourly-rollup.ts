// ============================================================================
// HOURLY ROLLUP (VPS cron `hourlyRollup`, at :10 in the 20 hours without a
// slaRollup)
//
// Keeps the Reports page about an hour behind. Writes check_sla_daily and
// check_report_daily up to the same minute, with the same MERGEs as the big
// runs, and records that minute as `countedThrough` (system_settings/sla_rollup)
// and `factsThrough` (system_settings/report_rollup).
//
// It never moves `dataThrough` or `completeThrough`. Those belong to the big
// runs: SLA reports, client mail and the public SLA API follow `dataThrough`,
// and a month becomes final by it. Rows past it are clipped by sla-math.ts.
//
// Imported by the VPS runner (vps/src/cron.ts), so no Cloud Function
// definitions here.
//
// Cost (dry runs 2027-01-01): 31 MB (SLA) + 76 MB (report) = 107 MB a run, 20
// runs a day, and yesterday once more at 00:10 and 01:10: about 2.4 GB a day,
// 73 GB a month. Firestore: about 165 reads and 2 writes a run.
// ============================================================================

import * as logger from "firebase-functions/logger";
import { firestore } from "./init";
import { REPORT_ROLLUP_SETTINGS_DOC, messageOnly, readReportRollupSettings, rollupReportDay } from "./report-rollup";
import { buildCarryList, rollupSlaDay, type RollupDayResult } from "./sla-rollup";
import { isBigRunMissing, planRollupDays } from "./sla-rollup-plan";
import { readRollupSettings } from "./sla-snapshot";
import { SLA_ROLLUP_SETTINGS_DOC } from "./sla-types";

const MIN_MS = 60_000;
/** Per MERGE. At most 4 days in 2 tables, so 24 min. */
const MERGE_TIMEOUT_MS = 3 * MIN_MS;
/**
 * No MERGE and no record starts later than this after the start, by the real
 * clock. BigQuery's timeout does not cover a process that freezes: without this
 * it could wake up hours later and write over a day a big run has closed. The
 * last MERGE ends within 28 min, inside the job's 30 min lease.
 */
const RUN_LIMIT_MS = 25 * MIN_MS;

export interface HourlyRollupResult {
  /** Null when the run skipped: the big SLA run has never run, or its latest run is missing. */
  countedThrough: number | null;
  /** Null when the run skipped, or the big report run has never run. */
  factsThrough: number | null;
  bytesBilled: number;
}

/**
 * The whole cron job. A failed SLA part records nothing. A failed report part
 * records only `countedThrough`. Both throw, so the cron shows the failure.
 */
export async function runHourlyRollup(nowMs: number = Date.now()): Promise<HourlyRollupResult> {
  const startedMs = Date.now();
  const assertInTime = () => {
    if (Date.now() - startedMs >= RUN_LIMIT_MS) throw new Error("The hourly rollup took too long and stopped");
  };
  try {
    const cutMs = Math.floor(nowMs / MIN_MS) * MIN_MS;
    const [sla, report] = await Promise.all([readRollupSettings(), readReportRollupSettings()]);
    if (!sla) {
      logger.warn("[hourly] no SLA rollup yet, nothing to extend");
      return { countedThrough: null, factsThrough: null, bytesBilled: 0 };
    }
    // After a long stop the cron can start both at once, and they would write the same rows.
    if (isBigRunMissing(nowMs, sla.dataThrough)) {
      logger.warn("[hourly] skipped: the latest big SLA run has not finished", { dataThrough: new Date(sla.dataThrough).toISOString() });
      return { countedThrough: null, factsThrough: null, bytesBilled: 0 };
    }
    const carry = await buildCarryList();
    const write = async (rollupDay: typeof rollupSlaDay, completeThrough: string | null | undefined) => {
      const days: RollupDayResult[] = [];
      for (const d of planRollupDays(cutMs, completeThrough)) {
        assertInTime();
        days.push(await rollupDay(d.dayStartMs, d.cutMs, carry, { jobTimeoutMs: MERGE_TIMEOUT_MS }));
      }
      return days;
    };

    const days = await write(rollupSlaDay, sla.completeThrough);
    let reportError: unknown = null;
    if (report) {
      try {
        days.push(...await write(rollupReportDay, report.completeThrough));
      } catch (error) {
        reportError = error;
      }
    }
    const factsThrough = report && !reportError ? cutMs : null;

    // One batch: the page's cache is renewed when either moves, so moving them
    // together costs each account one query instead of two.
    assertInTime();
    const batch = firestore.batch();
    batch.set(firestore.doc(SLA_ROLLUP_SETTINGS_DOC), { countedThrough: cutMs }, { merge: true });
    if (factsThrough !== null) batch.set(firestore.doc(REPORT_ROLLUP_SETTINGS_DOC), { factsThrough }, { merge: true });
    await batch.commit();

    if (reportError) throw reportError;
    const bytesBilled = days.reduce((sum, d) => sum + d.bytesBilled, 0);
    logger.info("[hourly] rollup done", { days: days.map((d) => d.day), bytesBilled });
    return { countedThrough: cutMs, factsThrough, bytesBilled };
  } catch (error) {
    throw messageOnly(error);
  }
}
