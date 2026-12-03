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
    // `isOpen()` is false while Dexie is still opening. Reuse the handle until it has
    // actually failed; dropping it here let two concurrent requests open two
    // connections and close the first one mid-query.
    if (!openDb.db.hasFailed()) return openDb.db;
    openDb = null;
  }
  openDb?.db.close();
  const db = openTenantDb(tenantId);
  openDb = { tenantId, db };
  // A cross-tab upgrade/close must not leave this worker on a dead connection.
  db.on('versionchange', () => dropDb(db));
  db.on('close', () => {
    if (openDb?.db === db) openDb = null;
  });
  return db;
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
