import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EXPENSE_CATEGORY_TEMPLATES } from './seed.ts';

describe('expense category templates', () => {
  it('match the migrated D1 templates exactly', () => {
    const db = new DatabaseSync(':memory:');
    const migrations = new URL('../migrations/', import.meta.url);
    try {
      for (const file of readdirSync(migrations)
        .filter((name) => name.endsWith('.sql'))
        .sort()) {
        db.exec(readFileSync(new URL(file, migrations), 'utf8'));
      }
      expect(
        db
          .prepare(
            'SELECT * FROM expense_category_templates ORDER BY sort_order',
          )
          .all(),
      ).toEqual(EXPENSE_CATEGORY_TEMPLATES);
    } finally {
      db.close();
    }
  });
});
