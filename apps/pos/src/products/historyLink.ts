import type { Role } from '@bikri/core';
import type { HistoryRef } from '../data/catalog.ts';
import { billVisible } from '../state/reportScope.ts';

export type HistoryLinkAccess = {
  role: Role;
  support: boolean;
  canViewReports: boolean;
  canViewCost: boolean;
  canCreatePurchase: boolean;
  /** The shop's business date (`useBusinessDates`). */
  today: string;
  branchId: string | null;
};

/**
 * Stock-history rows link only to screens this profile may actually open (13 §5):
 * a delivery reveals purchase unit costs, and a bill from another day or branch is a
 * dead-end "no access" screen for a cashier (screens/13, UI-H1).
 */
export function historyLinkVisible(
  ref: HistoryRef,
  access: HistoryLinkAccess,
): boolean {
  if (ref.kind === 'purchase')
    return access.canCreatePurchase || access.canViewCost;
  return billVisible(
    access.role,
    access.support,
    access.canViewReports,
    ref.businessDate === access.today,
    access.branchId === null || ref.branchId === access.branchId,
  );
}

/** A row's sold price follows the same bill-visibility gate as its bill link (D-358). */
export function visibleHistorySoldPrice(
  soldPrice: number | null,
  ref: HistoryRef | null,
  access: HistoryLinkAccess,
): number | null {
  if (soldPrice === null || ref === null || ref.kind === 'purchase')
    return null;
  return historyLinkVisible(ref, access) ? soldPrice : null;
}
