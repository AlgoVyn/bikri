import { englishA4Labels } from '@bikri/printer';
import { afterEach, describe, expect, it } from 'vitest';
import { completeSale } from '../data/sale.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, sale, shopWithStock, t2Cart } from '../data/testShop.ts';
import { type A4Document, a4PrintHtml, pageLineGroups } from './a4Document.ts';
import { saleA4Document, testA4Document } from './a4Documents.ts';

afterEach(dropTestDbs);

async function soldShop(prefix = 'a4') {
  const fx = await shopWithStock(prefix);
  await addShop(fx.db);
  const input = sale(t2Cart(fx.phone, fx.buds), [
    { method: 'cash', amount: 5000000 },
  ]);
  await completeSale(fx.db, input, fx.ctx, NOW);
  return { ...fx, saleId: input.saleId };
}

describe('Option B A4 documents', () => {
  it('builds the sale invoice from local rows', async () => {
    const { db, saleId } = await soldShop();
    const doc = await saleA4Document(db, saleId, {
      words: true,
    });
    expect(doc).not.toBeNull();
    expect(doc).toMatchObject({
      title: 'INVOICE',
      number: 'A-A-1',
      totalLabel: 'TOTAL',
      total: 'Rs 43,000',
    });
    expect(doc?.lines.map((line) => line.name)).toEqual([
      'Galaxy A15',
      'Earbuds',
    ]);
    expect(doc?.words).toBe('Rupees forty-three thousand only');
    expect(doc?.details.map((row) => row.label)).toContain('Cashier');
    expect(doc?.details.map((row) => row.label)).toContain('Payment');
    expect(doc?.box?.rows[0]).toMatchObject({ label: 'Cash' });
  });

  it('can omit amount-in-words', async () => {
    const { db, saleId } = await soldShop('a4b');
    const doc = await saleA4Document(db, saleId, {
      words: false,
    });
    expect(doc?.words).toBeUndefined();
  });

  it('builds a test page with the shop header', async () => {
    const fx = await shopWithStock('a4test');
    await addShop(fx.db);
    const doc = await testA4Document(fx.db);
    expect(doc.title).toBe('INVOICE');
    expect(doc.number).toBe('TEST-0001');
    expect(doc.lines[0]?.name).toBe('Test item');
    expect(doc.words).toContain('Rupees');
  });

  it('prints the canvas as an A4 page', () => {
    const html = a4PrintHtml(['data:image/png;base64,abc']);
    expect(html).toContain('@page { size: A4; margin: 0 }');
    expect(html).toContain('width: 210mm');
    expect(html).toContain('data:image/png;base64,abc');
  });
});

describe('A4 page packing', () => {
  it('fills intermediate pages before reserving the final totals', () => {
    const lines = Array.from({ length: 100 }, (_, index) => ({
      name: `Item ${index + 1}`,
      qty: '1',
      amount: 'Rs 100',
    }));
    const doc = {
      lang: 'en',
      labels: englishA4Labels,
      shop: {},
      logo: null,
      title: 'INVOICE',
      number: 'A-1',
      date: '01 Jan 2026',
      details: [],
      showRate: true,
      showDiscount: false,
      lines,
      totals: [{ label: 'Subtotal', value: 'Rs 10,000' }],
      totalLabel: 'TOTAL',
      total: 'Rs 10,000',
      words: 'Rupees ten thousand only',
      terms: 'Terms',
      poweredBy: 'Powered by AlgoVyn',
    };
    const groups = pageLineGroups(doc as unknown as A4Document);
    expect(groups).not.toBeNull();
    expect(groups?.flat()).toEqual(lines);
    expect(groups?.[0]?.length ?? 0).toBeGreaterThan(25);
  });
});
