import { SYNC_EXPORT_ORDER } from '../../packages/core/src/schemas/sync.ts';
import { TABLE_COLUMNS } from '../../packages/db/src/tables.ts';

/** Global tables that are not part of a per-tenant restore. */
export const GLOBAL_TABLES = [
  'meta',
  'tenants',
  'shop_requests',
  'operator_audit',
  'expense_category_templates',
];

/** Platform tables that must be present in a complete dump (no per-tenant counts). */
export const PLATFORM_TABLES = [
  'shop_requests',
  'operator_audit',
  'expense_category_templates',
];

/**
 * Stable manifest order. New migration tables are appended automatically; add them
 * here when their position matters for readable backup diffs.
 */
const BACKUP_ORDER = [
  'tenant_usage',
  'change_log',
  'change_log_watermarks',
  'applied_tx',
  'sync_conflicts',
  'devices',
  'branch_device_codes',
  'enrolment_codes',
  'owner_email_codes',
  'owner_export_restarts',
  'shop',
  'branches',
  'staff',
  'categories',
  'products',
  'bundle_items',
  'product_barcodes',
  'customers',
  'suppliers',
  'expense_categories',
  'promises',
  'sales',
  'quotations',
  'quotation_lines',
  'sale_lines',
  'payments',
  'refunds',
  'refund_lines',
  'sale_voids',
  'ledger_entries',
  'stock_movements',
  'purchases',
  'purchase_lines',
  'supplier_returns',
  'supplier_return_lines',
  'expenses',
  'cash_moves',
  'day_closes',
  'audit_log',
];

/**
 * Tenant tables included in the nightly backup manifest, derived from the generated
 * schema so a migration automatically joins the backup unless it is global.
 */
export const BACKUP_TABLES = [
  ...BACKUP_ORDER.filter((table) => Object.hasOwn(TABLE_COLUMNS, table)),
  ...Object.keys(TABLE_COLUMNS).filter(
    (table) => !GLOBAL_TABLES.includes(table) && !BACKUP_ORDER.includes(table),
  ),
];

/**
 * Tables in a per-tenant `bikri-export` zip (snapshot tables without operational rows), in
 * dependency order so restore never writes a payment before its refund/purchase/return.
 */
export const EXPORT_TABLES = [...SYNC_EXPORT_ORDER];
