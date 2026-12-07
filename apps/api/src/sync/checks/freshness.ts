/**
 * Whether a till could have known a server-side value when it rang a sale/quote.
 *
 * `deviceSeenAt` is the latest completed pull and `devicePrevSeenAt` the one before it.
 * If the value predates the device's enrolment it was in the enrolment snapshot.
 * `prev_seen_at` only advances after two completed pulls >= 15 min apart (`routes/sync.ts`),
 * and cannot advance while a till is offline; therefore any value already present at or
 * before `prev_seen_at` (with `updated <= entryAt`) was provably on the till even if a
 * tampered request claims an earlier same-day `entryAt`, while legitimate offline sales
 * rung after `prev_seen_at` (`updated > prev_seen_at`) and pushed before or after a
 * single catch-up pull (`deviceSeenAt > entryAt`) remain accepted (D-328, API-M1).
 */
export function deviceKnewAt(
  updatedAt: number,
  entryAt: number,
  deviceSeenAt: number,
  deviceEnrolledAt: number,
  devicePrevSeenAt = 0,
): boolean {
  const updated = Number(updatedAt ?? 0);
  if (updated <= 0) return true;
  // The sale/quote predates this value, so the value cannot govern it.
  if (updated > entryAt) return false;
  if (updated <= Number(deviceEnrolledAt ?? 0)) return true;
  const prev = Number(devicePrevSeenAt ?? 0);
  if (prev > 0 && updated <= prev) return true;
  return Number(deviceSeenAt ?? 0) <= entryAt && updated <= deviceSeenAt;
}
