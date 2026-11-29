import { afterEach, describe, expect, it } from 'vitest';
import { addSampleProducts } from './homeSamples.ts';
import { dropTestDbs } from './testDb.ts';
import { readyDb } from './testShop.ts';

afterEach(dropTestDbs);

describe('starter catalogue', () => {
  it('creates the eight sample products with opening stock', async () => {
    const db = await readyDb('samples');
    expect(await addSampleProducts(db, 'st-1')).toBe(8);
    const products = await db.products.toArray();
    expect(products.map((product) => product.name_en)).toContain(
      'USB-C cable 1 m',
    );
    expect(await db.stock_movements.count()).toBe(8);
  });
});
