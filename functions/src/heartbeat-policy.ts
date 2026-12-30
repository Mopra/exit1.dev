/** Rules for heartbeat checks. Pure: pass in the clock. */

const MINUTE_MS = 60_000;
const DEFAULT_INTERVAL_MINUTES = 60;

/** How often a heartbeat expects a ping. The one place for the default of an hour. */
export function heartbeatIntervalMs(check: { checkFrequency?: unknown }): number {
  return (Number(check.checkFrequency) || DEFAULT_INTERVAL_MINUTES) * MINUTE_MS;
}
