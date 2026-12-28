import { lineRevenue as coreLineRevenue } from '@bikri/core';
import type { SyncedRow } from '@bikri/db';

/** Shared sale helpers used by both the core checkout chunk and report/office code. */
export const BACKDATE_REASON_MAX = 120;

const n = (value: unknown): number => Number(value ?? 0);

/** 07 §1: profit uses revenue ex-tax and ex-rounding. */
export function lineRevenue(line: SyncedRow, taxInclusive: boolean): number {
  return coreLineRevenue(
    n(line.net),
    n(line.bill_discount_alloc),
    n(line.tax_alloc),
    taxInclusive,
  );
}
