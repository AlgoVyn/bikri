import { describe, expect, it } from 'vitest';
import { largeFixture } from '../seed/large.ts';
import { fullId, measure, productRow, saleRows } from './measure-d1.mjs';

describe('T-062 D1 size measurement', () => {
  it('builds a scratch DB from the real migrations and reports growth', () => {
    const result = measure({ bills: 20, days: 5 });
    expect(result.tenants).toBe(2);
    expect(result.billsPerShop).toBe(20);
    expect(result.bytesPerBill).toBeGreaterThan(0);
    // The fixture uses 26-character ULIDs like the app: 20 reference bills measure
    // ~2.25 KB/bill (20,000 bills measure ~3.29 KB/bill). A short-ID regression
    // drops below 2 KB/bill, while 4,500 catches index/bloat regressions.
    expect(result.bytesPerBill).toBeGreaterThan(2_000);
    expect(result.bytesPerBill).toBeLessThan(4_500);
    expect(result.bytesPerShopYear).toBeGreaterThan(result.bytesPerBill);
    expect(result.logicalRowsPerBill).toBe(19);
    expect(result.billsPerDay).toBeCloseTo(4);
    // Replaying all migrations in a scratch SQLite file usually takes ~10-20 s;
    // 30 s timed out on a loaded CI runner and cost a deploy, so leave real headroom.
  }, 120_000);

  it('generates the documented large fixture shape without the file', () => {
    const fixture = largeFixture({
      products: 3,
      customers: 2,
      bills: 4,
      days: 2,
    });
    expect(fixture.meta).toMatchObject({
      products: 3,
      customers: 2,
      bills: 4,
      days: 2,
    });
    expect(fixture.products).toHaveLength(3);
    expect(fixture.customers).toHaveLength(2);
    expect(fixture.bills).toHaveLength(4);
    expect(fixture.bills[0]?.sale.paid_total).toBeGreaterThan(0);
  });

  it('keeps the sale payment + udhaar split valid', () => {
    const { sale, payment, ledger } = saleRows(
      't',
      1,
      ['p-t-0'],
      'c-t-0',
      Date.UTC(2026, 9, 28),
    );
    expect(sale.paid_total + sale.udhaar_amount).toBe(sale.total);
    expect(payment.amount).toBe(sale.paid_total);
    expect(ledger.amount).toBe(sale.udhaar_amount);
  });

  it('uses consistent 26-character identifiers for every synthetic row', () => {
    const now = Date.UTC(2026, 9, 28);
    const product = productRow('perf-a', 7, now);
    const { sale, lines, payment, ledger, movements } = saleRows(
      'perf-a',
      42,
      [product.id],
      fullId('C', 'perf-a', 1),
      now,
    );
    const ids = [
      fullId('T', 'perf-a'),
      product.id,
      fullId('C', 'perf-a', 1),
      sale.id,
      sale.branch_id,
      sale.device_id,
      sale.staff_id,
      payment.id,
      payment.sale_id,
      ledger.id,
      ledger.source_id,
      ...lines.map((line) => line.id),
      ...movements.map((movement) => movement.id),
    ];
    for (const id of ids) expect(id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);
    expect(sale.id).toBe(ledger.source_id);
    expect(lines.every((line) => line.sale_id === sale.id)).toBe(true);
    expect(movements.every((movement) => movement.ref_id === sale.id)).toBe(
      true,
    );
    expect(product.id).not.toBe(productRow('perf-b', 7, now).id);
  });
});
