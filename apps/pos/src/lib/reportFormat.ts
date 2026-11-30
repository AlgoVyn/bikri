import { formatQtyFromMilli } from '@bikri/core';
import type { TFunction } from 'i18next';
import { formatBusinessDate, formatTimestamp } from './date.ts';

export const DAY = 86_400_000;

export { addDays } from '@bikri/core';

export function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.floor((end - start) / DAY) + 1;
}

export function qtyText(milli: number, unit = 'pc'): string {
  return formatQtyFromMilli(milli, unit);
}

export function percentText(bp: number): string {
  return `${(bp / 100).toFixed(1)}%`;
}

export { categoryName } from './category.ts';

export function groupName(
  row: { name: string; nameUr: string },
  lang: string,
): string {
  if (lang === 'ur' && row.nameUr.trim() !== '') return row.nameUr;
  return row.name;
}

export function shortDate(date: string, lang: string): string {
  return formatBusinessDate(date, lang, 'UTC', 'dateShort');
}

export function longDate(date: string, lang: string): string {
  return formatBusinessDate(date, lang, 'UTC', 'weekday');
}

export function timeText(at: number, lang: string, timeZone: string): string {
  return formatTimestamp(at, lang, timeZone, 'time');
}

export function bucketLabel(t: TFunction, bucket: string): string {
  return t(
    `office.reports.bucket_${bucket.replaceAll('-', '_').replace('+', 'plus')}`,
  );
}
