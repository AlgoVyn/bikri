/**
 * Whether a till could have known a server-side value when it rang a sale/quote.
 *
 * `deviceSeenAt` is the latest completed pull. If the value predates the device's
 * enrolment it was in the enrolment snapshot. Otherwise the device had to have
 * pulled it at or before the entry time. A pull that happened after the sale cannot
 * retroactively make the sale stale (D-328), and a value changed after the pull is
 * not known even when the sale is recent.
 */
export function deviceKnewAt(
  updatedAt: number,
  entryAt: number,
  deviceSeenAt: number,
  deviceEnrolledAt: number,
): boolean {
  const updated = Number(updatedAt ?? 0);
  if (updated <= 0) return true;
  // The sale/quote predates this value, so the value cannot govern it.
  if (updated > entryAt) return false;
  if (updated <= Number(deviceEnrolledAt ?? 0)) return true;
  return Number(deviceSeenAt ?? 0) <= entryAt && updated <= deviceSeenAt;
}
