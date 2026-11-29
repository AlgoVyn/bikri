/** `YYYY-MM-DD` in the shop's time zone (02 §1), computed on the device. */
export const DEFAULT_TIME_ZONE = 'Asia/Karachi';
const DATE_FORMATS = new Map<string, Intl.DateTimeFormat>();
const VALID_ZONES = new Set<string>();
const INVALID_ZONES = new Set<string>();

/**
 * True when `value` is an IANA time zone this runtime knows. A shop row can be edited by an
 * operator import or a restore, so a typo must be caught before it reaches a sale. Results
 * are cached: `businessDate` runs on the sell path.
 */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64)
    return false;
  if (VALID_ZONES.has(value)) return true;
  if (INVALID_ZONES.has(value)) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value });
    if (VALID_ZONES.size < 200) VALID_ZONES.add(value);
    return true;
  } catch {
    if (INVALID_ZONES.size < 100) INVALID_ZONES.add(value);
    return false;
  }
}

function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  // A stored typo must not make every sale fail: keep selling on the documented default.
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  let formatter = DATE_FORMATS.get(zone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    // Bound the cache: an operator import can name many zones, and each formatter is
    // expensive. Past the cap, uncommon zones are formatted without caching.
    if (DATE_FORMATS.size < 100) DATE_FORMATS.set(zone, formatter);
  }
  return formatter;
}

export function businessDate(
  now: number,
  timeZone = DEFAULT_TIME_ZONE,
): string {
  // en-CA formats as YYYY-MM-DD, so the ISO business date needs no parts lookup.
  return dateFormatter(timeZone).format(new Date(now));
}

/** Add whole days to a `YYYY-MM-DD` business date, without a local-time zone shift. */
export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** The previous calendar month in business dates. */
export function lastMonthRange(today: string): { from: string; to: string } {
  const [year = 1970, month = 1] = today.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 2, 1));
  const last = new Date(Date.UTC(year, month - 1, 0));
  return {
    from: first.toISOString().slice(0, 10),
    to: last.toISOString().slice(0, 10),
  };
}
