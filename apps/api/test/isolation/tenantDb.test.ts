import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  assertTenantScoped,
  insertSql,
  resetScopeCache,
  SCOPE_CACHE_MAX,
  scopeCacheSize,
  shardOf,
  TenantScopeError,
  tenantDb,
  upsertSql,
} from '../../src/db/tenantDb.ts';

const T = 1_793_050_000_000;
const A = { id: 'tenant-a', db_shard: 'DB' };
const B = { id: 'tenant-b', db_shard: 'DB' };

describe('assertTenantScoped', () => {
  it.each([
    'SELECT * FROM products WHERE tenant_id = ?1 AND id = ?2',
    'SELECT * FROM "products" WHERE tenant_id = ?1 AND id = ?2',
    'SELECT * FROM main.products WHERE tenant_id = ?1 AND id = ?2',
    'SELECT * FROM(sales) WHERE tenant_id = ?1',
    'SELECT * FROM (sales) WHERE tenant_id = ?1',
    'SELECT * FROM\n(sales) WHERE tenant_id = ?1',
    'SELECT p.id FROM products p JOIN product_barcodes b ON b.tenant_id = ?1 AND b.product_id = p.id WHERE p.tenant_id = ?1',
    'UPDATE products SET price = ?2 WHERE tenant_id = ?1 AND id = ?3',
    'DELETE FROM change_log WHERE tenant_id = ?1 AND seq < ?2',
    'INSERT INTO products (tenant_id, id) VALUES (?1, ?2)',
    'INSERT INTO change_log (tenant_id, tbl) SELECT ?1, tbl FROM sales WHERE tenant_id = ?1',
    'SELECT * FROM tenants WHERE id = ?1',
    'SELECT value FROM meta',
    'WITH x AS (SELECT 1 AS n) SELECT n FROM x',
  ])('accepts %s', (sql) => {
    expect(() => assertTenantScoped(sql)).not.toThrow();
  });

  it.each([
    'SELECT * FROM products WHERE id = ?1',
    'SELECT * FROM "products" WHERE id = ?1',
    'SELECT * FROM main.products WHERE id = ?1',
    'SELECT * FROM(sales) WHERE id = ?1',
    'SELECT * FROM (sales) WHERE id = ?1',
    'SELECT * FROM products WHERE tenant_id = ?2',
    'SELECT * FROM products p JOIN product_barcodes b ON b.product_id = p.id WHERE p.tenant_id = ?1',
    'UPDATE sales SET status = ?2 WHERE id = ?3',
    'DELETE FROM products',
    'INSERT INTO products (id, tenant_id) VALUES (?2, ?1)',
    'INSERT INTO products (tenant_id, id) VALUES (?2, ?1)',
    // A comma join of two unaliased tenant tables cannot be proven scoped by two bare
    // `tenant_id = ?1` predicates.
    'SELECT * FROM products, sales WHERE tenant_id = ?1 AND tenant_id = ?1',
    // An aliased comma join must carry a predicate for each alias.
    'SELECT * FROM products p, sales s WHERE p.tenant_id = ?1 AND p.tenant_id = ?1',
    'SELECT * FROM products p JOIN sales s ON s.tenant_id = ?1 WHERE p.tenant_id = ?1 AND ?1 = ?1 AND p.tenant_id = ?1 AND s.tenant_id = ?1 AND p.id = s.id AND (SELECT COUNT(*) FROM sales, products) > 0',
    // A multi-row VALUES only scopes its first row.
    'INSERT INTO products (tenant_id, id) VALUES (?1, ?2), (?3, ?4)',
    // A quoted alias still has to carry its own predicate.
    'SELECT * FROM products AS "p" JOIN product_barcodes AS "b" ON b.product_id = p.id WHERE p.tenant_id = ?1',
    // A CTE/derived table can satisfy the predicate count with its outer alias while
    // the inner tenant table is unscoped.
    'WITH x AS (SELECT * FROM products) SELECT * FROM x WHERE x.tenant_id = ?1',
    'WITH x AS MATERIALIZED (SELECT * FROM products) SELECT * FROM x WHERE x.tenant_id = ?1',
    'WITH x AS (SELECT * FROM products WHERE tenant_id = ?1) SELECT * FROM x WHERE x.tenant_id = ?1',
    'SELECT * FROM (SELECT * FROM products) p WHERE p.tenant_id = ?1',
    'SELECT * FROM (SELECT * FROM products WHERE tenant_id = ?1) p WHERE p.tenant_id = ?1',
    // A duplicate outer predicate cannot cover an unscoped subquery (API-L1).
    'SELECT * FROM sales WHERE tenant_id = ?1 AND tenant_id = ?1 AND EXISTS (SELECT 1 FROM products WHERE id = ?2)',
    // Duplicate alias predicates cannot cover an unaliased joined table.
    'SELECT * FROM products JOIN sales s ON s.tenant_id = ?1 WHERE s.tenant_id = ?1',
  ])('refuses %s', (sql) => {
    expect(() => assertTenantScoped(sql)).toThrow(TenantScopeError);
  });

  it('accepts a quoted alias that carries its tenant predicate', () => {
    expect(() =>
      assertTenantScoped(
        'SELECT p.id FROM products AS "p" JOIN product_barcodes AS "b" ON b.tenant_id = ?1 AND b.product_id = p.id WHERE p.tenant_id = ?1',
      ),
    ).not.toThrow();
  });

  it('accepts a subquery that binds its own tenant predicate', () => {
    expect(() =>
      assertTenantScoped(
        'SELECT * FROM sales WHERE tenant_id = ?1 AND EXISTS (SELECT 1 FROM products WHERE tenant_id = ?1 AND id = ?2)',
      ),
    ).not.toThrow();
  });

  it('keeps the scope cache bounded (LRU eviction, API-L7/M16)', () => {
    resetScopeCache();
    const sql = (n: number) =>
      `SELECT id FROM products WHERE tenant_id = ?1 AND id <> 'row-${n}'`;
    for (let n = 0; n < SCOPE_CACHE_MAX + 5; n += 1) assertTenantScoped(sql(n));
    expect(scopeCacheSize()).toBe(SCOPE_CACHE_MAX);
    // The evicted oldest statement is re-validated (and still accepted).
    expect(() => assertTenantScoped(sql(0))).not.toThrow();
    expect(scopeCacheSize()).toBe(SCOPE_CACHE_MAX);
    // A refused statement is never cached.
    expect(() => assertTenantScoped('SELECT * FROM products')).toThrow(
      TenantScopeError,
    );
    expect(() => assertTenantScoped('SELECT * FROM products')).toThrow(
      TenantScopeError,
    );
  });

  it('collapses variable-length IN placeholder runs to one cache entry', () => {
    resetScopeCache();
    for (let n = 1; n <= 90; n += 1) {
      const params = Array.from({ length: n }, (_, i) => `?${i + 2}`).join(
        ', ',
      );
      assertTenantScoped(
        `SELECT id FROM products WHERE tenant_id = ?1 AND id IN (${params})`,
      );
    }
    expect(scopeCacheSize()).toBe(1);
    // A different placeholder count shares the same key, but an unscoped statement with
    // a different shape is still refused.
    expect(() =>
      assertTenantScoped('SELECT id FROM products WHERE id IN (?1, ?2)'),
    ).toThrow(TenantScopeError);
    expect(scopeCacheSize()).toBe(1);
  });
});

describe('statement builders', () => {
  it('builds INSERT with tenant_id first and drops a tenant_id from the row', () => {
    const [sql, params] = insertSql('categories', {
      tenant_id: 'evil',
      id: 'c1',
      name_en: 'Phones',
    });
    expect(sql).toBe(
      'INSERT INTO categories (tenant_id, id, name_en) VALUES (?1, ?2, ?3)',
    );
    expect(params).toEqual(['c1', 'Phones']);
    assertTenantScoped(sql);
  });

  it('builds an upsert keyed by (tenant_id, id)', () => {
    const [sql] = upsertSql('categories', { id: 'c1', name_en: 'Phones' });
    expect(sql).toMatch(
      /ON CONFLICT\(tenant_id, id\) DO UPDATE SET name_en = excluded\.name_en$/,
    );
    assertTenantScoped(sql);
  });

  it('refuses platform tables and bad column names', () => {
    expect(() => insertSql('tenants' as never, { id: 'x' })).toThrow(
      TenantScopeError,
    );
    expect(() =>
      insertSql('categories', { 'id) VALUES (1); --': 'x' }),
    ).toThrow(TenantScopeError);
  });

  it('resolves only known shards', () => {
    expect(shardOf(env, A)).toBe(env.DB);
    expect(() => shardOf(env, { id: 'x', db_shard: 'DB2' })).toThrow(
      /unknown D1 shard/,
    );
  });
});

describe('tenantDb against D1', () => {
  beforeAll(async () => {
    const tenant = (id: string, slug: string) =>
      env.DB.prepare(
        'INSERT OR IGNORE INTO tenants (id, slug, display_name, restore_epoch, created_by_email, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)',
      ).bind(id, slug, slug, String(T), 'operator@example.com', T);
    await env.DB.batch([tenant(A.id, 'shop-a'), tenant(B.id, 'shop-b')]);
  });

  it('writes and reads only its own tenant with colliding ids', async () => {
    const a = tenantDb(env, A);
    const b = tenantDb(env, B);
    const row = { id: 'cat1', name_en: 'Phones', created_at: T, updated_at: T };
    await a.batch([a.upsert('categories', row)]);
    await b.batch([b.upsert('categories', { ...row, name_en: 'Cables' })]);
    await b.run(
      'UPDATE categories SET name_en = ?2 WHERE tenant_id = ?1 AND id = ?3',
      'Chargers',
      'cat1',
    );
    expect(
      await a.select<{ name_en: string }>(
        'SELECT name_en FROM categories WHERE tenant_id = ?1',
      ),
    ).toEqual([{ name_en: 'Phones' }]);
    expect(
      await b.first<{ name_en: string }>(
        'SELECT name_en FROM categories WHERE tenant_id = ?1 AND id = ?2',
        'cat1',
      ),
    ).toEqual({ name_en: 'Chargers' });
  });

  it('refuses an unscoped statement before it reaches D1', () => {
    const a = tenantDb(env, A);
    expect(() => a.prepare('SELECT * FROM categories')).toThrow(
      TenantScopeError,
    );
    expect(() => tenantDb(env, { id: '', db_shard: 'DB' })).toThrow();
  });
});
