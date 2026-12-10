import { BASE_PATH, businessDate } from '@bikri/core';

export const FREE_WRITES_PER_DAY = 100_000;
export const FREE_READS_PER_DAY = 5_000_000;
export const SHOP_SHARE = 0.7;
export const D1_LIMIT_BYTES = 500 * 1024 * 1024;
export const BACKUP_STALE_MS = 36 * 60 * 60 * 1000;
export const DEFAULT_WRITE_BUDGET = 13_000;
export const OPS_CHUNK = 200;
export const EXPORT_PAGE = 1000;

const STATUSES = [
  'active',
  'read_only',
  'suspended',
  'maintenance',
  'deleting',
  'deleted',
] as const;

export type KnownStatus = (typeof STATUSES)[number];

export function statusLabelKey(status: string): string {
  switch (status) {
    case 'active':
      return 'admin.status_active';
    case 'read_only':
      return 'admin.status_read_only';
    case 'suspended':
      return 'admin.status_suspended';
    case 'maintenance':
      return 'admin.status_maintenance';
    case 'deleting':
      return 'admin.status_deleting';
    case 'deleted':
      return 'admin.status_deleted';
    default:
      return 'admin.status_unknown';
  }
}

export function knownStatuses(): readonly KnownStatus[] {
  return STATUSES;
}

export function localeOf(lang: string): string {
  return lang === 'ur' ? 'ur-PK' : 'en-GB';
}

/**
 * Urdu is right-to-left; a bare "1.7 MB" or a date would be reordered around the
 * unit or its punctuation. Unicode isolates keep the formatted value left-to-right
 * inside an Urdu sentence.
 */
function inReadingDirection(text: string, lang: string): string {
  return lang === 'ur' ? `\u2066${text}\u2069` : text;
}

/* Operators page/scan the same dashboard repeatedly; constructing a formatter on every
   cell is measurable. One entry per language/option pair. */
const numberFormats = new Map<string, Intl.NumberFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const dayFormats = new Map<string, Intl.DateTimeFormat>();

function numberFormat(lang: string, digits: number): Intl.NumberFormat {
  const key = `${lang}:${digits}`;
  let format = numberFormats.get(key);
  if (format === undefined) {
    format = new Intl.NumberFormat(localeOf(lang), {
      maximumFractionDigits: digits,
    });
    numberFormats.set(key, format);
  }
  return format;
}

export function formatCount(value: number, lang: string): string {
  return inReadingDirection(numberFormat(lang, 0).format(value), lang);
}

export function formatBytes(bytes: number, lang: string): string {
  const units = ['B', 'KB', 'MB', 'GB'] as const;
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  const text = numberFormat(lang, i === 0 ? 0 : 1).format(n);
  const unit = units[i] ?? 'B';
  return inReadingDirection(`${text} ${unit}`, lang);
}

/** Date and time in Asia/Karachi. Left as the locale writes it: Urdu dates carry
 *  their own month names and separators, so isolating the whole string reorders them. */
export function formatWhen(ms: number, lang: string): string {
  let format = dateTimeFormats.get(lang);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(localeOf(lang), {
      timeZone: 'Asia/Karachi',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    dateTimeFormats.set(lang, format);
  }
  return format.format(ms);
}

/** Short axis/day label for a YYYY-MM-DD business date. */
export function formatDayShort(iso: string, lang: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(iso)) return iso;
  const [year, month, day] = iso.split('-').map(Number);
  let format = dayFormats.get(lang);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(localeOf(lang), {
      timeZone: 'Asia/Karachi',
      day: '2-digit',
      month: 'short',
    });
    dayFormats.set(lang, format);
  }
  return format.format(
    new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1, 12)),
  );
}

export function exportFilename(slug: string, at: number): string {
  return `bikri-export-${slug}-${businessDate(at)}.zip`;
}

/** Full href for an operator path. Lazy pages use anchors, not the router. */
export function adminHref(path: string): string {
  return `${BASE_PATH}${path}`;
}

export function barPercent(value: number, max: number): number {
  if (max <= 0) return value > 0 ? 100 : 0;
  return Math.max(0, Math.min(100, (value / max) * 100));
}

export const SLUG_RE = /^[a-z0-9-]{3,30}$/;
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function manifestKeyFor(sqlKey: string): string | null {
  if (!sqlKey.endsWith('.sql.gz')) return null;
  return `${sqlKey.slice(0, -'.sql.gz'.length)}.manifest.json`;
}

export function countdownParts(
  expiresAt: number,
  now: number,
): { hours: number; minutes: number; done: boolean } {
  const left = expiresAt - now;
  if (left <= 0) return { hours: 0, minutes: 0, done: true };
  return {
    hours: Math.floor(left / 3_600_000),
    minutes: Math.floor((left % 3_600_000) / 60_000),
    done: false,
  };
}

const ADMIN_FILTER_PREFIX = 'bikri.admin.filter.';

/**
 * Read tab-scoped filter state for an operator admin list (survives full-page
 * `<a href>` transitions between `/admin` and `/admin/tenants/:id` without
 * crossing into browser restarts or shop-side stores).
 */
export function readAdminFilter<T>(
  key: string,
  validate: (raw: unknown) => T,
): T {
  try {
    const raw = sessionStorage.getItem(`${ADMIN_FILTER_PREFIX}${key}`);
    if (!raw) return validate(null);
    return validate(JSON.parse(raw));
  } catch {
    return validate(null);
  }
}

export function writeAdminFilter(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(
      `${ADMIN_FILTER_PREFIX}${key}`,
      JSON.stringify(value),
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
