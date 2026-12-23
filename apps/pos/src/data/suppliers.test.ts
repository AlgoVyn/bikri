import { businessDate } from '@bikri/core';
import { afterEach, describe, expect, it } from 'vitest';
import { rebuildCaches } from './caches.ts';
import { ledgerContext, saveNewProduct } from './catalog.ts';
import {
  deliveryDetail,
  paySupplier,
  SupplierPaymentError,
  saveDelivery,
} from './purchases.ts';
import { expectedCash } from './reports.ts';
import { DEFAULT_STATEMENT_ITEM_LABELS } from './statement.ts';
import {
  createSupplier,
  deleteSupplier,
  SupplierBalanceError,
  supplierBalance,
  supplierList,
  supplierStatement,
  supplierStatementCsv,
  suppliersCsv,
  updateSupplier,
} from './suppliers.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb } from './testShop.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = businessDate(NOW, TZ);

async function setup(prefix = 'supplier') {
  const db = await readyDb(prefix);
  await addShop(db, { name: 'Bikri', timezone: TZ });
  const ctx = await ledgerContext(db, 'st-1');
  return { db, ctx };
}

async function product(
  db: Awaited<ReturnType<typeof readyDb>>,
  ctx: Awaited<ReturnType<typeof ledgerContext>>,
  name = 'Phone',
  cost = 110000,
) {
  return saveNewProduct(
    db,
    { name_en: name, price: 300000, cost, opening_milli: 20000 },
    ctx,
    { now: NOW },
  );
}

describe('suppliers and deliveries (T-045)', () => {
  it('AC 1: receiving 5 @ 1,200 on 20 @ 1,100 gives 25 on hand, avg 1,120 and last cost 1,200', async () => {
    const { db, ctx } = await setup();
    const item = await product(db, ctx);
    const supplier = await createSupplier(
      db,
      { name: 'Hall Road' },
      ctx,
      'st-1',
      NOW,
    );
    const purchaseId = 'delivery-1';
    const purchase = await saveDelivery(
      db,
      {
        purchaseId,
        supplierId: supplier.id,
        invoiceNo: 'SUP-552',
        date: TODAY,
        lines: [{ productId: item.id, qtyMilli: 5000, unitCost: 120000 }],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    expect(purchase).toMatchObject({
      total: 600000,
      line_count: 1,
      paid_now: 0,
      paid_method: null,
    });
    const [line] = await db.purchase_lines.toArray();
    expect(line).toMatchObject({
      line_total: 600000,
      charges_alloc: 0,
      landed_unit_cost: 120000,
    });
    const fresh = await db.products.get(item.id);
    expect(fresh).toMatchObject({ avg_cost: 112000, last_cost: 120000 });
    expect((await db.stock_levels.get(item.id))?.on_hand_milli).toBe(25000);
    expect(
      (await db.stock_movements.toArray()).find(
        (m) => m.reason_code === 'purchase',
      ),
    ).toMatchObject({ qty_delta_milli: 5000, unit_cost: 120000 });
    expect(await supplierBalance(db, supplier.id)).toBe(600000);
    expect((await supplierStatement(db, supplier.id)).rows).toMatchObject([
      {
        kind: 'purchase',
        invoiceNo: 'SUP-552',
        lineCount: 1,
        got: 600000,
        balance: 600000,
      },
    ]);
  });

  it('auto-generates a delivery number when the supplier invoice is blank', async () => {
    const { db, ctx } = await setup('supplier-auto-invoice');
    const item = await product(db, ctx);
    const supplier = await createSupplier(
      db,
      { name: 'Auto Co' },
      ctx,
      'st-1',
      NOW,
    );
    const purchase = await saveDelivery(
      db,
      {
        purchaseId: 'auto-invoice-1',
        supplierId: supplier.id,
        invoiceNo: '   ',
        date: TODAY,
        lines: [{ productId: item.id, qtyMilli: 1000, unitCost: 100000 }],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    expect(purchase.supplier_invoice_no).toMatch(/^BKR-\d{8}-[A-Z0-9]{6}$/u);
    expect(String(purchase.supplier_invoice_no).length).toBeLessThanOrEqual(30);
  });

  it('the header total ignores the search and the statement follows business dates', async () => {
    const { db, ctx } = await setup('order');
    const item = await product(db, ctx);
    const alpha = await createSupplier(db, { name: 'Alpha' }, ctx, 'st-1', NOW);
    const bravo = await createSupplier(db, { name: 'Bravo' }, ctx, 'st-1', NOW);
    const charlie = await createSupplier(
      db,
      { name: 'Charlie' },
      ctx,
      'st-1',
      NOW,
    );
    const delivery = (
      id: string,
      supplierId: string,
      date: string,
      cost: number,
    ) =>
      saveDelivery(
        db,
        {
          purchaseId: id,
          supplierId,
          invoiceNo: '',
          date,
          lines: [{ productId: item.id, qtyMilli: 1000, unitCost: cost }],
          otherCharges: 0,
          paidNow: 0,
        },
        ctx,
        { today: '2026-10-31', now: NOW + 2000 },
      );
    await delivery('p-alpha', alpha.id, '2026-10-01', 100000);
    await delivery('p-bravo', bravo.id, '2026-10-02', 200000);

    const names = async (
      sort: 'name' | 'balance' | 'last',
      direction?: 'asc' | 'desc',
    ) =>
      (await supplierList(db, { sort, direction })).rows.map(
        (row) => row.supplier.name,
      );
    expect(await names('name')).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(await names('name', 'desc')).toEqual(['Charlie', 'Bravo', 'Alpha']);
    expect(await names('balance', 'desc')).toEqual([
      'Bravo',
      'Alpha',
      'Charlie',
    ]);
    expect(await names('balance', 'asc')).toEqual([
      'Charlie',
      'Alpha',
      'Bravo',
    ]);
    expect(await names('last', 'desc')).toEqual(['Bravo', 'Alpha', 'Charlie']);
    expect(await names('last', 'asc')).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(charlie.id).toBeTruthy();

    const filtered = await supplierList(db, { query: 'alpha' });
    expect(filtered.rows.map((row) => row.supplier.name)).toEqual(['Alpha']);
    expect(filtered.rows[0]?.lastDeliveryDate).toBe('2026-10-01');
    // screens/13: total you owe suppliers is a shop total (D-126), not a search result.
    expect(filtered.totalOwed).toBe(300000);

    // A payment dated 10 Oct is entered after a back-dated delivery; the ledger is
    // newest first by business date, like the customer statement.
    await paySupplier(
      db,
      {
        paymentId: 'pay-alpha',
        supplierId: alpha.id,
        amount: 100000,
        method: 'cash',
      },
      ctx,
      Date.parse('2026-10-10T12:00:00+05:00'),
    );
    const statement = await supplierStatement(db, alpha.id);
    expect(
      statement.rows.map((row) => String(row.entry.business_date)),
    ).toEqual(['2026-10-10', '2026-10-01']);
    expect(statement.rows[0]?.balance).toBe(0);
    expect(statement.rows[1]?.balance).toBe(100000);
  });

  it('keeps the latest delivery date on the party cache and rebuilds it from purchases', async () => {
    const { db, ctx } = await setup('supplier-cache');
    const item = await product(db, ctx);
    const supplier = await createSupplier(
      db,
      { name: 'Cache Co' },
      ctx,
      'st-1',
      NOW,
    );
    const today = '2026-10-31';
    const deliver = (id: string, date: string, cost = 100000) =>
      saveDelivery(
        db,
        {
          purchaseId: id,
          supplierId: supplier.id,
          invoiceNo: '',
          date,
          lines: [{ productId: item.id, qtyMilli: 1000, unitCost: cost }],
          otherCharges: 0,
          paidNow: 0,
        },
        ctx,
        { today, now: NOW + 2000 },
      );
    await deliver('cache-new', '2026-10-05');
    await deliver('cache-old', '2026-10-01');
    // A later payment rebuilds the balance row; it must keep the delivery date.
    await paySupplier(
      db,
      {
        paymentId: 'cache-payment',
        supplierId: supplier.id,
        amount: 50000,
        method: 'cash',
      },
      ctx,
      NOW + 4000,
    );
    expect(
      (await db.party_balances.get(['supplier', supplier.id]))
        ?.last_delivery_date,
    ).toBe('2026-10-05');
    const listed = (await supplierList(db)).rows.find(
      (row) => row.supplier.id === supplier.id,
    );
    expect(listed?.lastDeliveryDate).toBe('2026-10-05');

    // A restore/initial snapshot clears the party cache; rebuild reads purchases once.
    await db.party_balances.clear();
    await rebuildCaches(db);
    expect(
      (await db.party_balances.get(['supplier', supplier.id]))
        ?.last_delivery_date,
    ).toBe('2026-10-05');

    // A free delivery writes no ledger row (so no ordinary balance update), but the
    // supplier list must still show its latest delivery.
    const free = await createSupplier(
      db,
      { name: 'Free Co' },
      ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      db,
      {
        purchaseId: 'cache-free',
        supplierId: free.id,
        invoiceNo: '',
        date: today,
        lines: [{ productId: item.id, qtyMilli: 1000, unitCost: 0 }],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today, now: NOW + 3000 },
    );
    expect(await db.party_balances.get(['supplier', free.id])).toMatchObject({
      balance: 0,
      last_delivery_date: today,
    });
    expect(
      (await supplierList(db)).rows.find((row) => row.supplier.id === free.id)
        ?.lastDeliveryDate,
    ).toBe(today);
  });

  it('search is optional, the header total stays shop-wide, and deleted/empty rows are refused', async () => {
    const { db, ctx } = await setup('list-extra');
    const alpha = await createSupplier(
      db,
      { name: 'Alpha', phone: '+92 300 1112223' },
      ctx,
      'st-1',
      NOW,
    );
    const charlie = await createSupplier(
      db,
      { name: 'Charlie' },
      ctx,
      'st-1',
      NOW,
    );
    const delta = await createSupplier(
      db,
      { name: 'Delta', opening: 5000 },
      ctx,
      'st-1',
      NOW,
    );
    const all = await supplierList(db);
    const charlieRow = all.rows.find((row) => row.supplier.id === charlie.id);
    expect(charlieRow?.lastDeliveryDate).toBeNull();
    expect(suppliersCsv([charlieRow as never])).toContain('Charlie,,0,');
    expect((await supplierList(db, { query: '' })).rows).toHaveLength(3);
    expect(
      (await supplierList(db, { query: '0300 111' })).rows.map(
        (row) => row.supplier.name,
      ),
    ).toEqual(['Alpha']);
    const none = await supplierList(db, { query: 'zzz' });
    expect(none.rows).toEqual([]);
    expect(none.totalOwed).toBe(all.totalOwed);
    const statement = await supplierStatement(db, delta.id);
    expect(statement.rows[0]?.kind).toBe('opening');
    // A supplier refund is a positive ledger row and a 'refund' statement kind.
    const refundId = 'supplier-refund';
    await db.payments.add({
      id: refundId,
      direction: 'in',
      method: 'cash',
      purpose: 'supplier_refund',
      amount: 5000,
      party_type: 'supplier',
      party_id: delta.id,
      business_date: '2026-10-15',
      created_at: NOW + 3000,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
    } as never);
    await db.ledger_entries.add({
      id: 'le-refund',
      party_type: 'supplier',
      party_id: delta.id,
      amount: 5000,
      source_type: 'payment',
      source_id: refundId,
      business_date: '2026-10-15',
      created_at: NOW + 3000,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
    } as never);
    expect(
      (await supplierStatement(db, delta.id)).rows.some(
        (entry) => entry.kind === 'refund',
      ),
    ).toBe(true);
    await expect(
      deleteSupplier(db, delta.id, 'st-1', NOW + 4000),
    ).rejects.toBeInstanceOf(SupplierBalanceError);
    await expect(
      createSupplier(db, { name: '   ' }, ctx, 'st-1', NOW),
    ).rejects.toThrow('name');
    await expect(
      createSupplier(db, { name: 'Neg', opening: -1 }, ctx, 'st-1', NOW),
    ).rejects.toThrow('non-negative');
    await expect(
      updateSupplier(db, 'missing', { name: 'X' }, 'st-1', NOW),
    ).rejects.toThrow('supplier not found');
    expect(alpha.id).not.toBe(charlie.id);
  });

  it('AC 2/3: paid now 5,500 cash is a supplier payment and reduces the balance and expected cash', async () => {
    const { db, ctx } = await setup('paid');
    const item = await product(db, ctx);
    const supplier = await createSupplier(
      db,
      { name: 'Hall Road' },
      ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      db,
      {
        purchaseId: 'delivery-paid',
        supplierId: supplier.id,
        date: TODAY,
        lines: [{ productId: item.id, qtyMilli: 5000, unitCost: 120000 }],
        otherCharges: 0,
        paidNow: 550000,
        paidMethod: 'cash',
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    const payment = (await db.payments.toArray()).find(
      (p) => p.purpose === 'purchase_paid_now',
    );
    expect(payment).toMatchObject({
      direction: 'out',
      method: 'cash',
      amount: 550000,
      party_type: 'supplier',
      party_id: supplier.id,
    });
    expect(await supplierBalance(db, supplier.id)).toBe(50000);
    const expected = await expectedCash(db, 'dev-1', NOW + 2000);
    expect(expected).toBe(-550000);
    const fresh = await db.products.get(item.id);
    expect(fresh?.avg_cost).toBe(112000);
    expect(await supplierList(db)).toMatchObject({
      totalOwed: 50000,
      rows: [{ balance: 50000 }],
    });
  });

  it('AC 5: freight 300 splits 200/100 by line total and lands in each line', async () => {
    const { db, ctx } = await setup('freight');
    const a = await product(db, ctx, 'A', 100000);
    const b = await product(db, ctx, 'B', 100000);
    const supplier = await createSupplier(
      db,
      { name: 'Freight Co' },
      ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      db,
      {
        purchaseId: 'delivery-freight',
        supplierId: supplier.id,
        date: TODAY,
        lines: [
          { productId: a.id, qtyMilli: 6000, unitCost: 100000 },
          { productId: b.id, qtyMilli: 3000, unitCost: 100000 },
        ],
        otherCharges: 30000,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    const lines = (await db.purchase_lines.toArray()).sort(
      (a, b) => Number(a.line_no) - Number(b.line_no),
    );
    expect(lines).toMatchObject([
      { charges_alloc: 20000, landed_unit_cost: 103333 },
      { charges_alloc: 10000, landed_unit_cost: 103333 },
    ]);
    const purchase = (await db.purchases.toArray())[0];
    expect(purchase).toMatchObject({ total: 930000, other_charges: 30000 });
  });

  it('averages duplicate product lines in order and accepts a zero-total delivery', async () => {
    const { db, ctx } = await setup('dupes');
    const item = await saveNewProduct(
      db,
      { name_en: 'Free sample', price: 100000, cost: 0, opening_milli: 0 },
      ctx,
      { now: NOW },
    );
    const supplier = await createSupplier(
      db,
      { name: 'Dup Co' },
      ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      db,
      {
        purchaseId: 'delivery-dupes',
        supplierId: supplier.id,
        date: TODAY,
        lines: [
          { productId: item.id, qtyMilli: 1000, unitCost: 100 },
          { productId: item.id, qtyMilli: 1000, unitCost: 300 },
        ],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    expect(await db.products.get(item.id)).toMatchObject({
      avg_cost: 200,
      last_cost: 300,
    });
    expect((await db.stock_levels.get(item.id))?.on_hand_milli).toBe(2000);

    const free = await saveDelivery(
      db,
      {
        purchaseId: 'delivery-free',
        supplierId: supplier.id,
        date: TODAY,
        lines: [{ productId: item.id, qtyMilli: 1000, unitCost: 0 }],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 2000 },
    );
    expect(free.total).toBe(0);
    expect(
      await db.ledger_entries
        .filter((row) => row.source_id === 'delivery-free')
        .count(),
    ).toBe(0);
    expect(
      await db.stock_movements
        .filter((row) => row.ref_id === 'delivery-free')
        .count(),
    ).toBe(1);
  });

  it('AC 4: no supplier expense category exists', async () => {
    const { db } = await setup('categories');
    expect(
      (await db.expense_categories.toArray()).some((c) =>
        /supplier/i.test(`${String(c.code)} ${String(c.name_en)}`),
      ),
    ).toBe(false);
  });

  it('pays a supplier, keeps the ledger and CSV headers', async () => {
    const { db, ctx } = await setup('pay');
    const supplier = await createSupplier(
      db,
      { name: 'Hall Road', phone: '03001234567', opening: 2000000 },
      ctx,
      'st-1',
      NOW,
    );
    await paySupplier(
      db,
      {
        paymentId: 'pay-supplier',
        supplierId: supplier.id,
        amount: 500000,
        method: 'cash',
        reference: 'TX1',
        note: 'Bank slip 42',
      },
      ctx,
      NOW + 1000,
    );
    expect(await supplierBalance(db, supplier.id)).toBe(1500000);
    const [supplierRow] = (await supplierList(db)).rows;
    expect(suppliersCsv([supplierRow] as never).split('\r\n')[0]).toBe(
      'name,phone,balance,last_delivery',
    );
    const statement = await supplierStatement(db, supplier.id);
    expect(statement.rows.map((r) => r.kind)).toEqual(['payment', 'opening']);
    expect(statement.rows[0]).toMatchObject({
      reference: 'TX1',
      paymentNote: 'Bank slip 42',
    });
    expect(
      supplierStatementCsv(
        statement.rows.map((r) => ({
          date: String(r.entry.business_date),
          description: r.kind,
          reference: r.reference,
          got: r.got,
          paid: r.paid,
          balance: r.balance,
        })),
        DEFAULT_STATEMENT_ITEM_LABELS,
      ).split('\r\n')[0],
    ).toBe('date,description,reference,got,paid,balance');
    expect(await db.payments.count()).toBe(1);
  });

  it('validates deliveries and payments', async () => {
    const { db, ctx } = await setup('errors');
    const item = await product(db, ctx);
    const supplier = await createSupplier(db, { name: 'S' }, ctx, 'st-1', NOW);
    const base = {
      purchaseId: 'bad',
      supplierId: supplier.id,
      date: TODAY,
      lines: [{ productId: item.id, qtyMilli: 1000, unitCost: 1000 }],
      otherCharges: 0,
      paidNow: 0,
    };
    await expect(
      saveDelivery(db, { ...base, lines: [] }, ctx, { today: TODAY }),
    ).rejects.toMatchObject({ code: 'lines' });
    await expect(
      saveDelivery(db, { ...base, date: '2020-01-01' }, ctx, { today: TODAY }),
    ).rejects.toMatchObject({ code: 'date' });
    await expect(
      saveDelivery(db, { ...base, paidNow: 999999 }, ctx, { today: TODAY }),
    ).rejects.toMatchObject({ code: 'paid' });
    await expect(
      saveDelivery(db, { ...base, paidNow: 100, paidMethod: null }, ctx, {
        today: TODAY,
      }),
    ).rejects.toMatchObject({ code: 'method' });
    await expect(
      saveDelivery(db, { ...base, supplierId: 'missing' }, ctx, {
        today: TODAY,
      }),
    ).rejects.toMatchObject({ code: 'supplier' });
    await expect(
      saveDelivery(
        db,
        {
          ...base,
          lines: [{ productId: 'missing', qtyMilli: 1000, unitCost: 1000 }],
        },
        ctx,
        { today: TODAY },
      ),
    ).rejects.toMatchObject({ code: 'product' });
    const priceLines = Array.from({ length: 60 }, () => ({
      productId: item.id,
      qtyMilli: 1000,
      unitCost: 1000,
      updatePrice: 999999,
    }));
    await expect(
      saveDelivery(db, { ...base, lines: priceLines }, ctx, { today: TODAY }),
    ).rejects.toMatchObject({ code: 'too_many' });
    await expect(
      saveDelivery(
        db,
        {
          ...base,
          purchaseId: 'no-price-permission',
          lines: [
            {
              productId: item.id,
              qtyMilli: 1000,
              unitCost: 1000,
              updatePrice: 2000,
            },
          ],
        },
        ctx,
        { today: TODAY, canEditPrice: false },
      ),
    ).rejects.toMatchObject({ code: 'price' });
    // Without price changes the same 60 lines stay inside the per-action op budget.
    const plainLines = priceLines.map(({ updatePrice, ...line }) => line);
    await expect(
      saveDelivery(
        db,
        { ...base, purchaseId: 'many', lines: plainLines },
        ctx,
        { today: TODAY },
      ),
    ).resolves.toMatchObject({ line_count: 60 });

    await expect(
      paySupplier(
        db,
        { paymentId: 'x', supplierId: supplier.id, amount: 0, method: 'cash' },
        ctx,
        NOW,
      ),
    ).rejects.toBeInstanceOf(SupplierPaymentError);
    await expect(
      paySupplier(
        db,
        { paymentId: 'x', supplierId: 'missing', amount: 100, method: 'cash' },
        ctx,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'supplier' });
    const delivery = await saveDelivery(
      db,
      { ...base, purchaseId: 'ok' },
      ctx,
      {
        today: TODAY,
        now: NOW + 1000,
      },
    );
    const again = await saveDelivery(db, { ...base, purchaseId: 'ok' }, ctx, {
      today: TODAY,
      now: NOW + 2000,
    });
    expect(again.id).toBe(delivery.id);
    const paid = await paySupplier(
      db,
      {
        paymentId: 'same',
        supplierId: supplier.id,
        amount: 100,
        method: 'cash',
      },
      ctx,
      NOW + 3000,
    );
    const paidAgain = await paySupplier(
      db,
      {
        paymentId: 'same',
        supplierId: supplier.id,
        amount: 999,
        method: 'cash',
      },
      ctx,
      NOW + 4000,
    );
    expect(paidAgain.id).toBe(paid.id);
    expect(paidAgain.amount).toBe(100);
    await expect(
      deleteSupplier(db, supplier.id, 'st-1', NOW + 5000),
    ).rejects.toBeInstanceOf(SupplierBalanceError);
  });

  it('updates and soft-deletes a settled supplier', async () => {
    const { db, ctx } = await setup('edit');
    const supplier = await createSupplier(
      db,
      { name: 'Edit Me' },
      ctx,
      'st-1',
      NOW,
    );
    expect(
      await updateSupplier(
        db,
        supplier.id,
        { name: 'Edited', phone: '03001234567', address: 'A', note: 'N' },
        'st-1',
        NOW + 1000,
      ),
    ).toMatchObject({ name: 'Edited', phone: '03001234567' });
    await deleteSupplier(db, supplier.id, 'st-1', NOW + 2000);
    expect((await db.suppliers.get(supplier.id))?.deleted_at).not.toBeNull();
    const audit = (await db.audit_log.toArray()).find(
      (row) =>
        row.action === 'party_delete' &&
        row.entity === 'suppliers' &&
        row.entity_id === supplier.id,
    );
    expect(audit).toMatchObject({ staff_id: 'st-1', device_id: 'dev-1' });
    expect(String(audit?.before_json)).toContain('Edited');
  });
});

describe('supplier branches', () => {
  it('rejects a bundle or soft-deleted product in a delivery', async () => {
    const { db, ctx } = await setup('supplier-bundle');
    const supplier = await createSupplier(
      db,
      { name: 'Hall Road' },
      ctx,
      'st-1',
      NOW,
    );
    const item = await product(db, ctx);
    await db.products.put({
      id: 'bundle-1',
      name_en: 'Pack',
      sku: 'PACK-1',
      price: 1000,
      kind: 'bundle',
      track_stock: 0,
      unit: 'set',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    const delivery = (id: string, productId: string) =>
      saveDelivery(
        db,
        {
          purchaseId: id,
          supplierId: supplier.id,
          invoiceNo: '',
          date: TODAY,
          lines: [{ productId, qtyMilli: 1000, unitCost: 1000 }],
          otherCharges: 0,
          paidNow: 0,
        },
        ctx,
        { today: TODAY, now: NOW },
      );
    await expect(delivery('bundle-delivery', 'bundle-1')).rejects.toMatchObject(
      { code: 'product' },
    );
    await db.products.update(item.id, { deleted_at: NOW });
    await expect(delivery('deleted-delivery', item.id)).rejects.toMatchObject({
      code: 'product',
    });
  });

  it('covers search, price updates, invoices, returns and invalid lines', async () => {
    const { db, ctx } = await setup('branches');
    const item = await product(db, ctx, 'Item', 100000);
    const supplier = await createSupplier(
      db,
      { name: 'Search Me', phone: '03001234567' },
      ctx,
      'st-1',
      NOW,
    );
    expect((await supplierList(db, { query: 'search' })).rows).toHaveLength(1);
    expect((await supplierList(db, { query: '3001234567' })).rows).toHaveLength(
      1,
    );
    expect((await supplierList(db, { query: 'nope' })).rows).toEqual([]);
    const base = {
      purchaseId: 'branch-delivery',
      supplierId: supplier.id,
      date: TODAY,
      lines: [{ productId: item.id, qtyMilli: 1000, unitCost: 100000 }],
      otherCharges: 0,
      paidNow: 0,
    };
    await expect(
      saveDelivery(
        db,
        { ...base, date: businessDate(NOW + 2 * 86_400_000, TZ) },
        ctx,
        { today: TODAY },
      ),
    ).rejects.toMatchObject({ code: 'date' });
    await expect(
      saveDelivery(
        db,
        {
          ...base,
          lines: [{ productId: item.id, qtyMilli: 0, unitCost: 1000 }],
        },
        ctx,
        { today: TODAY },
      ),
    ).rejects.toMatchObject({ code: 'qty' });
    await expect(
      saveDelivery(
        db,
        {
          ...base,
          lines: [{ productId: item.id, qtyMilli: 1000, unitCost: -1 }],
        },
        ctx,
        { today: TODAY },
      ),
    ).rejects.toMatchObject({ code: 'cost' });
    await expect(
      saveDelivery(
        db,
        {
          ...base,
          lines: [
            {
              productId: item.id,
              qtyMilli: 1000,
              unitCost: 1000,
              updatePrice: -1,
            },
          ],
        },
        ctx,
        { today: TODAY },
      ),
    ).rejects.toMatchObject({ code: 'price' });
    await expect(
      saveDelivery(db, { ...base, paidNow: 0, paidMethod: 'cash' }, ctx, {
        today: TODAY,
      }),
    ).rejects.toMatchObject({ code: 'method' });
    await saveDelivery(
      db,
      {
        ...base,
        purchaseId: 'branch-price',
        invoiceNo: '',
        lines: [
          {
            productId: item.id,
            qtyMilli: 1000,
            unitCost: 100000,
            updatePrice: 350000,
          },
        ],
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    expect((await db.products.get(item.id))?.price).toBe(350000);
    expect(
      (await db.audit_log.toArray()).some((a) => a.action === 'price_change'),
    ).toBe(true);

    const [purchase] = await db.purchases.toArray();
    const returnId = 'supplier-return-1';
    await db.supplier_returns.add({
      id: returnId,
      supplier_id: supplier.id,
      purchase_id: purchase?.id ?? '',
      reason: 'Faulty',
      total: 10000,
      refund_received: 5000,
      refund_method: 'cash',
      line_count: 1,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 2000,
    });
    const refundId = 'supplier-refund-1';
    await db.payments.add({
      id: refundId,
      direction: 'in',
      method: 'cash',
      purpose: 'supplier_refund',
      amount: 5000,
      cash_tendered: null,
      change_given: null,
      reference: '',
      sale_id: null,
      refund_id: null,
      purchase_id: null,
      supplier_return_id: returnId,
      party_type: 'supplier',
      party_id: supplier.id,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 3000,
    });
    await db.ledger_entries.add({
      id: 'return-ledger',
      party_type: 'supplier',
      party_id: supplier.id,
      amount: -10000,
      source_type: 'supplier_return',
      source_id: returnId,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 2000,
    });
    await db.ledger_entries.add({
      id: 'refund-ledger',
      party_type: 'supplier',
      party_id: supplier.id,
      amount: 5000,
      source_type: 'payment',
      source_id: refundId,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 3000,
    });
    const statement = await supplierStatement(db, supplier.id);
    expect(statement.rows.map((r) => r.kind)).toEqual([
      'refund',
      'return',
      'purchase',
    ]);
    expect(statement.rows[0]).toMatchObject({ kind: 'refund', got: 5000 });
    expect(statement.rows[1]).toMatchObject({
      reason: 'Faulty',
      lineCount: 1,
      paid: 10000,
    });
  });

  it('pages a long supplier statement and keeps every row for an export', async () => {
    const db = await readyDb('supplier-page');
    const supplierId = 'long-supplier';
    await db.ledger_entries.bulkAdd(
      Array.from({ length: 250 }, (_, i) => ({
        id: `entry-${i}`,
        party_type: 'supplier',
        party_id: supplierId,
        amount: 1000,
        source_type: 'adjustment',
        source_id: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: NOW + i,
        updated_at: NOW,
        deleted_at: null,
        rev: 1,
      })) as never,
    );
    const page = await supplierStatement(db, supplierId, 100);
    expect(page.rows).toHaveLength(100);
    expect(page.hasMore).toBe(true);
    expect(page.rows[0]?.balance).toBe(250_000);
    expect(page.rows.at(-1)?.balance).toBe(151_000);
    expect(page.openingBalance).toBe(150_000);
    const full = await supplierStatement(
      db,
      supplierId,
      Number.POSITIVE_INFINITY,
    );
    expect(full.rows).toHaveLength(250);
    expect(full.hasMore).toBe(false);
  });

  it('uses the cached balance for a short statement page', async () => {
    const db = await readyDb('supplier-page-cache');
    const supplierId = 'short-supplier';
    await db.ledger_entries.bulkAdd([
      {
        id: 'short-1',
        party_type: 'supplier',
        party_id: supplierId,
        amount: 1000,
        source_type: 'adjustment',
        source_id: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
        rev: 1,
      },
      {
        id: 'short-2',
        party_type: 'supplier',
        party_id: supplierId,
        amount: 1000,
        source_type: 'adjustment',
        source_id: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: NOW + 1,
        updated_at: NOW,
        deleted_at: null,
        rev: 1,
      },
    ] as never);
    await db.party_balances.put({
      party_type: 'supplier',
      party_id: supplierId,
      balance: 2000,
      last_activity_at: NOW,
      oldest_unpaid_at: NOW,
    });
    const page = await supplierStatement(db, supplierId, 100);
    expect(page.hasMore).toBe(false);
    expect(page.balance).toBe(2000);
    expect(page.openingBalance).toBe(0);
  });

  it('filters the supplier statement by business date and keeps the opening balance', async () => {
    const { db, ctx } = await setup('supplier-range');
    const item = await product(db, ctx);
    const supplier = await createSupplier(
      db,
      { name: 'Range Co' },
      ctx,
      'st-1',
      NOW,
    );
    const earlier = businessDate(NOW - 5 * 86_400_000, TZ);
    await saveDelivery(
      db,
      {
        purchaseId: 'range-old',
        supplierId: supplier.id,
        invoiceNo: 'OLD-1',
        date: earlier,
        lines: [{ productId: item.id, qtyMilli: 2000, unitCost: 100000 }],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    await saveDelivery(
      db,
      {
        purchaseId: 'range-today',
        supplierId: supplier.id,
        invoiceNo: 'NEW-1',
        date: TODAY,
        lines: [{ productId: item.id, qtyMilli: 5000, unitCost: 120000 }],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 2000 },
    );

    const all = await supplierStatement(db, supplier.id);
    expect(all.rows).toHaveLength(2);
    expect(all.openingBalance).toBe(0);

    const today = await supplierStatement(db, supplier.id, 200, {
      from: TODAY,
      to: TODAY,
    });
    expect(today.rows).toHaveLength(1);
    expect(today.rows[0]).toMatchObject({
      invoiceNo: 'NEW-1',
      got: 600000,
      balance: 800000,
    });
    expect(today.openingBalance).toBe(200000);
    expect(today.hasMore).toBe(false);
  });

  it('adds delivery item lines to detailed statement exports', async () => {
    const { db, ctx } = await setup('supplier-items');
    const phone = await product(db, ctx, 'Phone', 110000);
    const cable = await product(db, ctx, 'Cable', 40000);
    const supplier = await createSupplier(
      db,
      { name: 'Items Co' },
      ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      db,
      {
        purchaseId: 'items-1',
        supplierId: supplier.id,
        invoiceNo: 'ITEMS-1',
        date: TODAY,
        lines: [
          { productId: phone.id, qtyMilli: 5000, unitCost: 120000 },
          { productId: cable.id, qtyMilli: 3000, unitCost: 50000 },
        ],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );

    const detail = await deliveryDetail(db, 'items-1');
    expect(detail?.lines).toMatchObject([
      {
        name: 'Phone',
        unit: 'pc',
        qtyMilli: 5000,
        unitCost: 120000,
        lineTotal: 600000,
        returnedMilli: 0,
      },
      {
        name: 'Cable',
        unit: 'pc',
        qtyMilli: 3000,
        unitCost: 50000,
        lineTotal: 150000,
        returnedMilli: 0,
      },
    ]);
    expect(detail?.balance).toBe(750000);

    const compact = await supplierStatement(db, supplier.id);
    expect(compact.rows[0]?.items).toBeUndefined();

    const detailed = await supplierStatement(
      db,
      supplier.id,
      Number.POSITIVE_INFINITY,
      undefined,
      true,
    );
    expect(detailed.rows[0]?.items).toEqual([
      { name: 'Phone', qtyMilli: 5000, unitPrice: 120000, amount: 600000 },
      { name: 'Cable', qtyMilli: 3000, unitPrice: 50000, amount: 150000 },
    ]);
    const csv = supplierStatementCsv(
      detailed.rows.map((row) => ({
        date: String(row.entry.business_date),
        description: row.kind,
        got: row.got,
        paid: row.paid,
        balance: row.balance,
        items: row.items,
      })),
      DEFAULT_STATEMENT_ITEM_LABELS,
    );
    expect(csv).toContain('Phone × 5 · Rs 1,200 each — Rs 6,000');
    expect(csv).toContain('Cable × 3 · Rs 500 each — Rs 1,500');
  });

  it('returns a delivery detail with linked return quantities', async () => {
    const { db, ctx } = await setup('supplier-detail-returns');
    const item = await product(db, ctx);
    const supplier = await createSupplier(
      db,
      { name: 'Return Detail Co' },
      ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      db,
      {
        purchaseId: 'detail-return-1',
        supplierId: supplier.id,
        invoiceNo: 'DETAIL-1',
        date: TODAY,
        lines: [{ productId: item.id, qtyMilli: 5000, unitCost: 100000 }],
        otherCharges: 0,
        paidNow: 0,
      },
      ctx,
      { today: TODAY, now: NOW + 1000 },
    );
    const [line] = await db.purchase_lines.toArray();
    await db.supplier_returns.add({
      id: 'detail-return-ret',
      supplier_id: supplier.id,
      purchase_id: 'detail-return-1',
      reason: 'Faulty',
      total: 200000,
      refund_received: 0,
      refund_method: null,
      line_count: 1,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 2000,
      updated_at: NOW + 2000,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.supplier_return_lines.add({
      id: 'detail-return-line',
      return_id: 'detail-return-ret',
      line_no: 1,
      product_id: item.id,
      purchase_line_id: line?.id ?? null,
      qty_milli: 2000,
      unit_credit: 100000,
      line_total: 200000,
      cost_snapshot: 100000,
      created_at: NOW + 2000,
      updated_at: NOW + 2000,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.supplier_return_lines.add({
      id: 'detail-return-unlinked',
      return_id: 'detail-return-ret',
      line_no: 2,
      product_id: item.id,
      purchase_line_id: null,
      qty_milli: 1000,
      unit_credit: 100000,
      line_total: 100000,
      cost_snapshot: 100000,
      created_at: NOW + 2000,
      updated_at: NOW + 2000,
      deleted_at: null,
      rev: 1,
    } as never);

    const detail = await deliveryDetail(db, 'detail-return-1');
    expect(detail?.lines[0]?.returnedMilli).toBe(2000);
    expect(detail?.returns).toMatchObject([
      { reason: 'Faulty', total: 200000 },
    ]);
    expect(await deliveryDetail(db, 'missing-delivery')).toBeNull();
    await db.purchases.add({
      id: 'orphan-purchase',
      supplier_id: 'missing-supplier',
      supplier_invoice_no: 'ORPHAN',
      other_charges: 0,
      total: 1000,
      paid_now: 0,
      paid_method: null,
      line_count: 0,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    expect(await deliveryDetail(db, 'orphan-purchase')).toBeNull();
  });

  it('returns an empty statement for a supplier with no ledger', async () => {
    const db = await readyDb('supplier-empty');
    expect(await supplierStatement(db, 'missing')).toEqual({
      rows: [],
      openingBalance: 0,
      balance: 0,
      hasMore: false,
    });
  });
});
