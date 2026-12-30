/** The intervals a check can be set to, and what they mean for a heartbeat. */

// Nothing slower than 24 hours: the uptime rollup looks back 2 days.
export const CHECK_INTERVALS = [
  { value: 15, label: '15 seconds' },
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute' },
  { value: 120, label: '2 minutes' },
  { value: 300, label: '5 minutes' },
  { value: 600, label: '10 minutes' },
  { value: 900, label: '15 minutes' },
  { value: 1800, label: '30 minutes' },
  { value: 3600, label: '1 hour' },
  { value: 7200, label: '2 hours' },
  { value: 10800, label: '3 hours' },
  { value: 21600, label: '6 hours' },
  { value: 28800, label: '8 hours' },
  { value: 43200, label: '12 hours' },
  { value: 86400, label: '24 hours' },
] as const;

const HOUR = 3600;
const DAY = 86400;

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** Human label for an interval in seconds, also for values set through the API. */
export function formatIntervalLabel(seconds: number): string {
  const known = CHECK_INTERVALS.find((i) => i.value === seconds);
  if (known) return known.label;
  if (seconds < 60) return count(seconds, 'second');
  if (seconds >= 2 * DAY && seconds % DAY === 0) return count(seconds / DAY, 'day');
  if (seconds % HOUR === 0) return count(seconds / HOUR, 'hour');
  return count(Math.round(seconds / 60), 'minute');
}

/** The slack a late call gets. Same as in functions/src/heartbeat-policy.ts. */
const GRACE_RATIO = 0.2;
const MIN_GRACE_SECONDS = 5;

/**
 * How long after the last call a "calls stopped" alert comes.
 *
 * The server looks when the next call is overdue: one interval and a grace
 * period after the last one (functions/src/heartbeat-policy.ts). Then it
 * confirms: a new look every 30 seconds until `attempts` have failed or 5
 * minutes are over. With quick rechecks off, each new look is one more interval
 * away.
 */
export function heartbeatAlertText(seconds: number, attempts = 4, quickRecheck = true): string {
  const confirming = quickRecheck
    ? Math.min(attempts, 11) * 30
    : Math.min(attempts - 1, Math.floor(300 / seconds) + 1) * seconds;
  const total = seconds + Math.max(MIN_GRACE_SECONDS, seconds * GRACE_RATIO) + confirming;
  const [size, unit, step] =
    total >= 3 * DAY ? [DAY, 'days', 0.5] : total >= 2 * HOUR ? [HOUR, 'hours', 0.5] : [60, 'minutes', 1];
  return `If the calls stop, the alert comes about ${Math.ceil(total / size / step) * step} ${unit} after the last one.`;
}
