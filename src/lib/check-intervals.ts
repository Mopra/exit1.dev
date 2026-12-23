/** The intervals a check can be set to, and what they mean for a heartbeat. */

// Nothing slower than 24 hours: a heartbeat that went down is looked at again
// only after another interval, and the uptime rollup looks back 2 days.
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

/**
 * How long after the last call a "calls stopped" alert can come.
 *
 * The server looks at a heartbeat once per interval, give or take 20%
 * (NEXT_CHECK_JITTER_RATIO in functions/src/config.ts), and calls it late only
 * when a full interval has passed. A look just before that moment says "up",
 * and the next one is up to 1.2 intervals away: 2.2 intervals in all.
 *
 * Then it confirms: a new look every 30 seconds until `attempts` have failed or
 * 5 minutes are over. With quick rechecks off, each new look is one more
 * interval away.
 */
export function heartbeatAlertText(seconds: number, attempts = 4, quickRecheck = true): string {
  const nextLook = (seconds * 6) / 5;
  const confirming = quickRecheck
    ? Math.min(attempts, 11) * 30
    : Math.min((attempts - 1) * nextLook, 300 + nextLook);
  const latest = (seconds * 11) / 5 + confirming;
  const [size, unit] =
    seconds >= 2 * DAY && seconds % DAY === 0 ? [DAY, 'days']
      : seconds >= 2 * HOUR && seconds % HOUR === 0 ? [HOUR, 'hours']
        : [60, 'minutes'];
  const from = seconds < 60 ? `${seconds} seconds` : `${Math.floor(seconds / size)}`;
  return `If the calls stop, the alert comes between ${from} and ${Math.ceil(latest / size)} ${unit} after the last one.`;
}
