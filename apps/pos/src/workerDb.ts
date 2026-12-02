import { openTenantDb } from '@bikri/db';

/**
 * One Dexie connection shared by the report and sales handlers in the unified worker.
 * Opening a second handle for the same tenant duplicated the schema/connection cost and,
 * after a versionchange, could leave one handler on a closed database.
 */
let openDb: {
  tenantId: string;
  db: ReturnType<typeof openTenantDb>;
} | null = null;

export function dbFor(tenantId: string): ReturnType<typeof openTenantDb> {
  if (openDb?.tenantId === tenantId) {
    if (openDb.db.isOpen()) return openDb.db;
    openDb = null;
  }
  openDb?.db.close();
  openDb = { tenantId, db: openTenantDb(tenantId) };
  return openDb.db;
}

export function dropDb(db: ReturnType<typeof openTenantDb>): void {
  if (openDb?.db !== db) return;
  openDb = null;
  try {
    db.close();
  } catch {
    // Already closed; the next request opens a fresh handle.
  }
}
