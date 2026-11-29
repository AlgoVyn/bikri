import { SYNC_EXPORT_ORDER } from '../../packages/core/src/schemas/sync.ts';
import { TABLE_COLUMNS } from '../../packages/db/src/tables.ts';

/** Global tables that are not part of a per-tenant restore. */
const GLOBAL_TABLES = [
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
 * Tenant tables included in the nightly backup manifest, derived from the generated
 * schema so a migration automatically joins the backup unless it is global.
 */
export const BACKUP_TABLES = Object.keys(TABLE_COLUMNS).filter(
  (table) => !GLOBAL_TABLES.includes(table),
);

/**
 * Tables in a per-tenant `bikri-export` zip (snapshot tables without operational rows), in
 * dependency order so restore never writes a payment before its refund/purchase/return.
 */
export const EXPORT_TABLES = [...SYNC_EXPORT_ORDER];
