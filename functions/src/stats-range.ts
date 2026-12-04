// Pure range clamp for the stats history callable (history.ts).

/**
 * Hold a client-supplied stats range inside [now - retention, now].
 * A start that is missing or not a number falls back to the retention floor.
 */
export function clampStatsRange(
  rawStart: unknown,
  rawEnd: unknown,
  now: number,
  retentionMs: number,
): { startDate: number; endDate: number } {
  const floor = now - retentionMs;
  const end = typeof rawEnd === "number" && Number.isFinite(rawEnd) ? Math.min(rawEnd, now) : now;
  const start = typeof rawStart === "number" && Number.isFinite(rawStart) ? Math.max(rawStart, floor) : floor;
  const endDate = Math.max(end, floor);
  return { startDate: Math.min(start, endDate), endDate };
}
