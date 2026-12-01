import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

// CORE-L2 from the 2026-12-01 review: 0042's bundle-product update trigger fired on
// every UPDATE, so a malformed legacy line could not even be soft-deleted. A row
// imported before 0042 must survive 0043's narrowed trigger.
const MIGRATIONS = resolve(import.meta.dirname, '../packages/db/migrations');
const FILES = readdirSync(MIGRATIONS)
  .filter((file) => /^\d{4}_.+\.sql$/u.test(file))
  .sort();

function applyThrough(
  db: DatabaseSync,
  prefix: string,
  state: { at: number },
): void {
  for (; state.at < FILES.length; state.at += 1) {
    const file = FILES[state.at];
    if (!file || file.slice(0, 4) > prefix) break;
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function apply(db: DatabaseSync, file: string): void {
  db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
}

describe('0043 narrows the quotation bundle update trigger', () => {
  it('lets a malformed legacy line be soft-deleted', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = OFF');
    // Insert before 0038 so its bundle_exists_insert trigger does not reject the
    // deliberately malformed legacy row; 0038's update trigger still sees complete
    // bundle metadata on the later soft delete.
    const state = { at: 0 };
    applyThrough(db, '0037', state);
    db.exec(
      `INSERT INTO quotation_lines (
        tenant_id, id, quote_id, line_no, product_id, name_snapshot,
        qty_milli, unit_price, gross, net,
        bundle_id, bundle_group, bundle_name, bundle_qty, bundle_price,
        bundle_component_qty_milli, created_at, updated_at
      ) VALUES (
        't1', 'ql1', 'q1', 1, NULL, 'Phone',
        1000, 1000, 1000, 1000,
        'b1', 'g1', 'Bundle', 1, 1000,
        1000, 1, 1
      )`,
    );
    applyThrough(db, '0041', state);
    apply(db, '0042_quote_history_guards.sql');
    expect(() =>
      db.exec("UPDATE quotation_lines SET deleted_at = 1 WHERE id = 'ql1'"),
    ).toThrow(/needs a product/u);
    apply(db, '0043_quote_bundle_update_trigger.sql');
    expect(() =>
      db.exec("UPDATE quotation_lines SET deleted_at = 1 WHERE id = 'ql1'"),
    ).not.toThrow();
    expect(
      db
        .prepare("SELECT deleted_at FROM quotation_lines WHERE id = 'ql1'")
        .get(),
    ).toMatchObject({ deleted_at: 1 });
    db.close();
  });
});
