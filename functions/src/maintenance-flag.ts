// Pure: what the stored maintenance flag of a check is worth when an alert is
// about to go out.

/**
 * Whether a check doc read from Firestore still holds alerts back.
 *
 * The run that ends a window clears the flag through the status buffer, so the
 * doc says `maintenanceMode: true` for about 1.5 seconds more, and longer when
 * Firestore is slow or the write fails. That same run can find the site down
 * or back up. Going by the flag alone dropped that alert for good. A window
 * past its own end time is over, whatever the flag says.
 *
 * Waiting for the write instead is not enough: flushStatusUpdates() joins a
 * flush that is already under way, which may have started before this update,
 * and it resolves normally when the write fails.
 */
export function maintenanceHoldsAlerts(
  doc: { maintenanceMode?: unknown; maintenanceExpiresAt?: unknown },
  now: number,
): boolean {
  if (doc.maintenanceMode !== true) return false;
  const end = doc.maintenanceExpiresAt;
  return !(typeof end === "number" && end > 0 && end <= now);
}
