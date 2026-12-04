import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = resolve(import.meta.dirname, '../packages/db/migrations');
const FILES = readdirSync(MIGRATIONS)
  .filter((file) => /^\d{4}_.+\.sql$/u.test(file))
  .sort();

describe('0047 advances cost_changed_at on a catalogue last_cost edit', () => {
  it('updates only when the product updated_at advances', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = OFF');
    for (const file of FILES)
      db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));

    db.exec(
      `INSERT INTO products
       (tenant_id, id, name_en, sku, price, last_cost, avg_cost, updated_at, created_at)
       VALUES ('t1', 'p1', 'Phone', 'P-1', 1000, 1000, 1000, 1000, 1000)`,
    );
    db.exec(
      "UPDATE products SET last_cost = 1500, updated_at = 2000 WHERE id = 'p1'",
    );
    expect(
      db.prepare("SELECT cost_changed_at FROM products WHERE id = 'p1'").get(),
    ).toMatchObject({ cost_changed_at: 2000 });

    // The stock-movement trigger updates last_cost but not updated_at. That path
    // already owns cost_changed_at via the movement timestamp and must not be
    // overwritten with the stale product timestamp.
    db.exec("UPDATE products SET cost_changed_at = 3000 WHERE id = 'p1'");
    db.exec("UPDATE products SET last_cost = 1600 WHERE id = 'p1'");
    expect(
      db.prepare("SELECT cost_changed_at FROM products WHERE id = 'p1'").get(),
    ).toMatchObject({ cost_changed_at: 3000 });
    db.close();
  });
});
