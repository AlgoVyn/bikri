import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = resolve(import.meta.dirname, '../packages/db/migrations');
const FILES = readdirSync(MIGRATIONS)
  .filter((file) => /^\d{4}_.+\.sql$/u.test(file))
  .sort();

function migrate(db: DatabaseSync, files: readonly string[]): void {
  db.exec('PRAGMA foreign_keys = OFF');
  for (const file of files)
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
}

function product(
  db: DatabaseSync,
  tenant: string,
  id: string,
  over: {
    last_cost?: number;
    avg_cost?: number;
    updated_at?: number;
    created_at?: number;
    has_stock_movements?: number;
    cost_changed_at?: number;
  } = {},
): void {
  const lastCost = over.last_cost ?? 1000;
  db.prepare(
    `INSERT INTO products
     (tenant_id, id, name_en, sku, price, last_cost, avg_cost, updated_at, created_at, has_stock_movements, cost_changed_at)
     VALUES (?1, ?2, 'Phone', ?3, 1000, ?4, ?5, ?6, ?7, ?8, ?9)`,
  ).run(
    tenant,
    id,
    `SKU-${tenant}-${id}`,
    lastCost,
    over.avg_cost ?? lastCost,
    over.updated_at ?? 5000,
    over.created_at ?? 1000,
    over.has_stock_movements ?? 0,
    over.cost_changed_at ?? 0,
  );
}

describe('0048 advances cost_changed_at on every last_cost edit', () => {
  it('handles backwards and same-millisecond updated_at without touching another tenant', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db, FILES);
    product(db, 't1', 'p1');
    product(db, 't2', 'p1');

    db.exec(
      "UPDATE products SET last_cost = 1500, updated_at = 4000 WHERE tenant_id = 't1' AND id = 'p1'",
    );
    expect(
      db
        .prepare(
          "SELECT last_cost, cost_changed_at FROM products WHERE tenant_id = 't1' AND id = 'p1'",
        )
        .get(),
    ).toMatchObject({ last_cost: 1500, cost_changed_at: 5000 });

    db.exec(
      "UPDATE products SET last_cost = 1800, updated_at = 6000 WHERE tenant_id = 't1' AND id = 'p1'",
    );
    expect(
      db
        .prepare(
          "SELECT last_cost, cost_changed_at FROM products WHERE tenant_id = 't1' AND id = 'p1'",
        )
        .get(),
    ).toMatchObject({ last_cost: 1800, cost_changed_at: 6000 });

    // The stock-movement path updates last_cost without moving updated_at; the
    // 0045 movement trigger owns that timestamp and 0048 must not overwrite it.
    db.exec(
      "UPDATE products SET cost_changed_at = 9000 WHERE tenant_id = 't1' AND id = 'p1'",
    );
    db.exec(
      "UPDATE products SET last_cost = 1900 WHERE tenant_id = 't1' AND id = 'p1'",
    );
    expect(
      db
        .prepare(
          "SELECT cost_changed_at FROM products WHERE tenant_id = 't1' AND id = 'p1'",
        )
        .get(),
    ).toMatchObject({ cost_changed_at: 9000 });

    // The colliding id in the other tenant is not touched.
    expect(
      db
        .prepare(
          "SELECT last_cost, cost_changed_at FROM products WHERE tenant_id = 't2' AND id = 'p1'",
        )
        .get(),
    ).toMatchObject({ last_cost: 1000, cost_changed_at: 0 });
    db.close();
  });

  it('backfills a pre-0048 untracked catalogue edit', () => {
    const db = new DatabaseSync(':memory:');
    migrate(
      db,
      FILES.filter((file) => file < '0048'),
    );
    product(db, 't1', 'p1', {
      last_cost: 1500,
      avg_cost: 1000,
      updated_at: 7000,
      created_at: 1000,
    });
    db.exec(
      readFileSync(
        join(MIGRATIONS, '0048_last_cost_changed_at_fix.sql'),
        'utf8',
      ),
    );
    expect(
      db
        .prepare(
          "SELECT cost_changed_at FROM products WHERE tenant_id = 't1' AND id = 'p1'",
        )
        .get(),
    ).toMatchObject({ cost_changed_at: 7000 });
    db.close();
  });
});
