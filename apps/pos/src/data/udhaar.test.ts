import { businessDate, newId } from '@bikri/core';
import { afterEach, describe, expect, it } from 'vitest';
import { addProduct, emptyCart } from './cart.ts';
import { ledgerContext, saveNewProduct } from './catalog.ts';
import {
  CustomerBalanceError,
  createCustomer,
  createCustomerAccount,
  DuplicatePhoneError,
  deleteCustomer,
  updateCustomer,
} from './customers.ts';
import { refundSale } from './refunds.ts';
import { completeSale } from './sale.ts';
import { DEFAULT_STATEMENT_ITEM_LABELS } from './statement.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb, sale } from './testShop.ts';
import {
  chaseCsv,
  chaseList,
  createPromise,
  customerList,
  customerStatement,
  customersCsv,
  PaymentError,
  PromiseError,
  receivePayment,
  refreshPromises,
  reminderLink,
  reminderMessage,
  statementCsv,
} from './udhaar.ts';
import { voidSale } from './voids.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = businessDate(NOW, TZ);

async function setup(prefix = 'udhaar') {
  const db = await readyDb(prefix);
  await addShop(db, { name: 'Bikri', timezone: TZ });
  await db.staff.put({
    id: 'st-1',
    name: 'Owner',
    role: 'owner',
    permissions_json: '{}',
    active: 1,
    deleted_at: null,
    created_at: NOW,
    updated_at: NOW,
    rev: 1,
  } as never);
  const ctx = await ledgerContext(db, 'st-1');
  return { db, ctx };
}

async function customer(
  db: Awaited<ReturnType<typeof readyDb>>,
  name = 'Ali',
  phone = '+923001234567',
  contact_name = '',
) {
  return createCustomer(db, { name, phone, contact_name }, 'st-1', NOW);
}

async function udhaarSale(
  db: Awaited<ReturnType<typeof readyDb>>,
  ctx: Awaited<ReturnType<typeof ledgerContext>>,
  customerId: string,
  amount: number,
  now = NOW,
  name = 'Item',
) {
  const product = await saveNewProduct(
    db,
    { name_en: name, price: amount, opening_milli: 100000 },
    ctx,
    { now },
  );
  const cart = {
    ...addProduct(emptyCart('c1'), product, 1000, 'avg'),
    customer_id: customerId,
  };
  const saleId = `sale-${now}-${customerId}`;
  await completeSale(
    db,
    sale(cart, [{ method: 'udhaar', amount }], { saleId }),
    ctx,
    now,
  );
  return saleId;
}

describe('udhaar data', () => {
  it('rejects an impossible calendar date for a payment', async () => {
    const { db, ctx } = await setup('udhaar-date');
    const ali = await customer(db);
    await expect(
      receivePayment(
        db,
        {
          paymentId: 'pay-bad-date',
          customerId: ali.id,
          amount: 1000,
          method: 'cash',
          date: '2026-02-31',
        },
        ctx,
        { role: 'owner', today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'date' });
  });

  it('AC 1: a Rs 3,000 udhaar sale and a Rs 2,110 payment show 890 then 3,000 newest first', async () => {
    const { db, ctx } = await setup();
    const ali = await customer(db);
    await udhaarSale(db, ctx, ali.id, 300000);
    await receivePayment(
      db,
      {
        paymentId: 'pay-1',
        customerId: ali.id,
        amount: 211000,
        method: 'cash',
        reference: 'TX-123',
        note: 'Paid at counter',
        date: TODAY,
      },
      ctx,
      { role: 'owner', today: TODAY, now: NOW + 1000 },
    );
    const statement = await customerStatement(db, ali.id);
    expect(statement.rows.map((r) => [r.debit, r.credit, r.balance])).toEqual([
      [0, 211000, 89000],
      [300000, 0, 300000],
    ]);
    expect(statement.rows[0]).toMatchObject({
      reference: 'TX-123',
      paymentNote: 'Paid at counter',
    });
    expect(statement.balance).toBe(89000);
    expect((await customerList(db, { today: TODAY })).rows[0]).toMatchObject({
      balance: 89000,
    });
  });

  it('sorts a customer history newest first by business date', async () => {
    const { db, ctx } = await setup('statement-order');
    const ali = await customer(db);
    const oldDate = businessDate(NOW - 86_400_000, TZ);
    await udhaarSale(db, ctx, ali.id, 100000, NOW - 86_400_000, 'Old item');
    await udhaarSale(db, ctx, ali.id, 200000, NOW, 'New item');
    const statement = await customerStatement(db, ali.id);
    expect(
      statement.rows.map((row) => String(row.entry.business_date)),
    ).toEqual([TODAY, oldDate]);
    expect(statement.rows.map((row) => row.balance)).toEqual([300000, 100000]);
  });

  it('loads sale item lines for a detailed statement export', async () => {
    const { db, ctx } = await setup('statement-items');
    const ali = await customer(db);
    await udhaarSale(db, ctx, ali.id, 300000, NOW, 'Galaxy A15');
    const plain = await customerStatement(db, ali.id);
    expect(plain.rows[0]?.items).toBeUndefined();
    const detailed = await customerStatement(
      db,
      ali.id,
      undefined,
      Number.POSITIVE_INFINITY,
      true,
    );
    expect(detailed.rows[0]?.items).toEqual([
      { name: 'Galaxy A15', qtyMilli: 1000, unitPrice: 300000, amount: 300000 },
    ]);
    const csv = statementCsv(
      detailed.rows.map((row) => ({
        date: String(row.entry.business_date),
        description: row.kind,
        debit: row.debit,
        credit: row.credit,
        balance: row.balance,
        items: row.items,
      })),
      DEFAULT_STATEMENT_ITEM_LABELS,
    );
    expect(csv).toContain('Galaxy A15 × 1 · Rs 3,000 each — Rs 3,000');
  });

  it('AC 2/3: reminder text and wa.me URL; no phone means no link', () => {
    const message = reminderMessage('en', {
      name: 'Ali',
      shop: 'Bikri',
      balance: 300000,
      date: '27 Oct 2026',
    });
    expect(message).toBe(
      'Assalam-o-Alaikum Ali, your balance at Bikri is Rs 3,000 (as of 27 Oct 2026). Please clear it at your convenience. Thank you!',
    );
    const link = reminderLink('+923001234567', message);
    expect(link).toBe(
      `https://wa.me/923001234567?text=${encodeURIComponent(message)}`,
    );
    expect(
      link?.startsWith(
        'https://wa.me/923001234567?text=Assalam-o-Alaikum%20Ali%2C',
      ),
    ).toBe(true);
    expect(reminderLink('', message)).toBeNull();
    expect(
      reminderMessage('roman-ur', {
        name: 'Ali',
        shop: 'Bikri',
        balance: 100,
        date: 'x',
      }),
    ).toContain('baqaya Rs 1');
    expect(
      reminderMessage('ur', {
        name: 'Ali',
        shop: 'Bikri',
        balance: 100,
        date: 'x',
      }),
    ).toContain('بقایا');
  });

  it('AC 4: a promise is kept by a payment that covers it', async () => {
    const { db, ctx } = await setup('promise');
    const ali = await customer(db);
    await udhaarSale(db, ctx, ali.id, 300000);
    const promise = await createPromise(
      db,
      {
        customerId: ali.id,
        promisedOn: businessDate(NOW + 86_400_000, TZ),
        amount: 200000,
        note: 'Tomorrow',
      },
      'st-1',
      { today: TODAY, now: NOW },
    );
    expect(promise.status).toBe('open');
    await receivePayment(
      db,
      {
        paymentId: 'promise-pay',
        customerId: ali.id,
        amount: 200000,
        method: 'cash',
        date: TODAY,
      },
      ctx,
      { role: 'owner', today: TODAY, now: NOW + 1000 },
    );
    expect((await db.promises.get(promise.id))?.status).toBe('kept');
    const queued = (
      await db.outbox
        .filter((op) => op.tbl === 'promises' && op.row_id === promise.id)
        .toArray()
    ).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    expect(queued.at(-1)?.row?.status).toBe('kept');
  });

  it('takes a cashier payment without party.edit and leaves promises open (SYNC-H5)', async () => {
    const { db, ctx } = await setup('payment-perm');
    const ali = await customer(db);
    await db.staff.add({
      id: 'st-2',
      name: 'Sana',
      role: 'cashier',
      active: 1,
      // Cashier defaults grant party.edit; this till explicitly denied it.
      permissions_json: '{"payment.receive":true,"party.edit":false}',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    const cashier = await ledgerContext(db, 'st-2');
    await udhaarSale(db, ctx, ali.id, 300000);
    const promise = await createPromise(
      db,
      {
        customerId: ali.id,
        promisedOn: businessDate(NOW + 86_400_000, TZ),
        amount: 200000,
      },
      'st-1',
      { today: TODAY, now: NOW },
    );
    await receivePayment(
      db,
      {
        paymentId: 'cashier-pay',
        customerId: ali.id,
        amount: 200000,
        method: 'cash',
        date: TODAY,
      },
      cashier,
      { role: 'cashier', today: TODAY, now: NOW + 1000 },
    );
    // The payment itself is queued; no promises op may ride along (the Worker would
    // reject the whole transaction with 403).
    expect((await db.promises.get(promise.id))?.status).toBe('open');
    const promiseOps = await db.outbox
      .filter((op) => op.tbl === 'promises' && op.row_id === promise.id)
      .toArray();
    expect(promiseOps.every((op) => op.row?.status !== 'kept')).toBe(true);
    await db.staff.update('st-2', {
      permissions_json: '{"payment.receive":true,"party.edit":true}',
    });
    await receivePayment(
      db,
      {
        paymentId: 'cashier-pay-2',
        customerId: ali.id,
        amount: 100000,
        method: 'cash',
        date: TODAY,
      },
      cashier,
      { role: 'cashier', today: TODAY, now: NOW + 2000 },
    );
    expect((await db.promises.get(promise.id))?.status).toBe('kept');
  });

  it('does not refresh promises without an actor', async () => {
    const { db } = await setup('promise-no-actor');
    expect(
      await refreshPromises(db, { today: TODAY, now: NOW, actor: null }),
    ).toBe(0);
  });

  it('does not refresh promises for a staff member without party.edit', async () => {
    const { db } = await setup('promise-perm');
    await db.staff.put({
      id: 'st-2',
      name: 'Cashier',
      role: 'cashier',
      active: 1,
      permissions_json: '{"payment.receive":true,"party.edit":false}',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    expect(
      await refreshPromises(db, { today: TODAY, now: NOW, actor: 'st-2' }),
    ).toBe(0);
  });

  it('refreshes promises to broken the day after the date', async () => {
    const { db, ctx } = await setup('broken');
    const ali = await customer(db);
    await udhaarSale(db, ctx, ali.id, 100000);
    const promise = await createPromise(
      db,
      { customerId: ali.id, promisedOn: '2026-10-26', amount: null },
      'st-1',
      { today: '2026-10-25', now: NOW },
    );
    expect(
      await refreshPromises(db, { today: TODAY, now: NOW, actor: 'st-1' }),
    ).toBe(1);
    expect((await db.promises.get(promise.id))?.status).toBe('broken');
    const op = await db.outbox
      .where('[tbl+row_id]')
      .equals(['promises', promise.id])
      .last();
    expect(op?.row?.updated_by).toBe('st-1');
  });

  it('refreshes promises at most once per business day', async () => {
    const { db, ctx } = await setup('promise-gate');
    const ali = await customer(db);
    await udhaarSale(db, ctx, ali.id, 100000);
    await createPromise(
      db,
      { customerId: ali.id, promisedOn: '2026-10-26', amount: null },
      'st-1',
      { today: '2026-10-25', now: NOW },
    );
    expect(
      await refreshPromises(db, { today: TODAY, now: NOW, actor: 'st-1' }),
    ).toBe(1);
    expect(
      await refreshPromises(db, { today: TODAY, now: NOW, actor: 'st-1' }),
    ).toBe(0);
  });

  it('pages a long statement and keeps every row for an export', async () => {
    const { db } = await setup('statement-page');
    const customerId = 'long-customer';
    await db.ledger_entries.bulkAdd(
      Array.from({ length: 250 }, (_, i) => ({
        id: `entry-${i}`,
        party_type: 'customer',
        party_id: customerId,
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
    const page = await customerStatement(db, customerId, undefined, 100);
    expect(page.rows).toHaveLength(100);
    expect(page.hasMore).toBe(true);
    expect(page.rows[0]?.balance).toBe(250_000);
    expect(page.rows.at(-1)?.balance).toBe(151_000);
    expect(page.openingBalance).toBe(150_000);
    const full = await customerStatement(
      db,
      customerId,
      undefined,
      Number.POSITIVE_INFINITY,
    );
    expect(full.rows).toHaveLength(250);
    expect(full.hasMore).toBe(false);
  });

  it('uses the cached balance for a short statement page', async () => {
    const { db } = await setup('statement-cache');
    const customerId = 'short-customer';
    await db.ledger_entries.bulkAdd([
      {
        id: 'short-1',
        party_type: 'customer',
        party_id: customerId,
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
        party_type: 'customer',
        party_id: customerId,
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
      party_type: 'customer',
      party_id: customerId,
      balance: 2000,
      last_activity_at: NOW,
      oldest_unpaid_at: NOW,
    });
    const page = await customerStatement(db, customerId, undefined, 100);
    expect(page.hasMore).toBe(false);
    expect(page.balance).toBe(2000);
    expect(page.openingBalance).toBe(0);
  });

  it('AC 5: chase groups sum to the total, promises due at the top', async () => {
    const { db, ctx } = await setup('chase');
    const a = await customer(db, 'A', '', 'A Contact');
    const b = await customer(db, 'B', '');
    const c = await customer(db, 'C', '');
    const d = await customer(db, 'D', '');
    await udhaarSale(db, ctx, a.id, 100000, NOW - 40 * 86_400_000);
    await udhaarSale(db, ctx, b.id, 200000, NOW - 20 * 86_400_000);
    await udhaarSale(db, ctx, c.id, 300000, NOW - 2 * 86_400_000);
    await udhaarSale(db, ctx, d.id, 40000, NOW - 2 * 86_400_000);
    await createPromise(
      db,
      { customerId: d.id, promisedOn: TODAY, amount: 40000 },
      'st-1',
      { today: TODAY, now: NOW },
    );
    const list = await chaseList(db, { today: TODAY, now: NOW });
    expect(list.groups.map((g) => g.key)).toEqual([
      'promise',
      '0-7',
      '8-30',
      '31-60',
    ]);
    expect(list.groups.reduce((sum, g) => sum + g.total, 0)).toBe(list.total);
    expect(list.total).toBe(640000);
    expect(list.groups[0]?.total).toBe(40000);
    expect(chaseCsv(list, (key) => key)).toContain('A,A Contact');
  });

  it('filters and sorts customers, and exports the list CSV', async () => {
    const { db, ctx } = await setup('list');
    const a = await customer(db, 'Ali', '+923001234567', 'Ali Raza');
    const b = await customer(db, 'Bilal', '');
    await createCustomerAccount(
      db,
      { name: 'Credit', phone: '', opening: 50000 },
      ctx,
      'st-1',
      NOW,
    );
    await udhaarSale(db, ctx, a.id, 300000);
    await receivePayment(
      db,
      {
        paymentId: 'overpay',
        customerId: b.id,
        amount: 10000,
        method: 'cash',
        date: TODAY,
      },
      ctx,
      { role: 'owner', today: TODAY, now: NOW + 1000 },
    );
    const all = await customerList(db, { today: TODAY });
    expect(all.rows).toHaveLength(3);
    expect(
      (await customerList(db, { today: TODAY, filter: 'owes' })).rows.map(
        (r) => r.customer.name,
      ),
    ).toEqual(['Ali', 'Credit']);
    expect(
      (await customerList(db, { today: TODAY, filter: 'in_credit' })).rows.map(
        (r) => r.customer.name,
      ),
    ).toEqual(['Bilal']);
    const searched = await customerList(db, { today: TODAY, query: 'ali' });
    expect(searched.rows).toHaveLength(1);
    expect(
      (await customerList(db, { today: TODAY, query: 'raza' })).rows.map(
        (r) => r.customer.name,
      ),
    ).toEqual(['Ali']);
    // Header cards are shop totals, not search results.
    expect(searched.totalOwed).toBe(all.totalOwed);
    expect(searched.owingCount).toBe(all.owingCount);
    expect(
      (await customerList(db, { today: TODAY, query: '3001234567' })).rows,
    ).toHaveLength(1);
    const csv = customersCsv(all.rows, TZ, NOW);
    expect(csv.split('\r\n')[0]).toBe(
      'name,contact_name,phone,balance,oldest_unpaid_days,credit_limit,promise_on,last_activity',
    );
    expect(csv).toContain("Ali,Ali Raza,'+923001234567,3000,0,");
    expect(all.receivedThisMonth).toBe(10000);
  });

  it('statement range keeps the balance before the range', async () => {
    const { db, ctx } = await setup('range');
    const ali = await customer(db);
    await udhaarSale(db, ctx, ali.id, 300000);
    await receivePayment(
      db,
      {
        paymentId: 'range-pay',
        customerId: ali.id,
        amount: 100000,
        method: 'cash',
        reference: 'TX-RANGE',
        date: TODAY,
      },
      ctx,
      { role: 'owner', today: TODAY, now: NOW + 1000 },
    );
    const statement = await customerStatement(db, ali.id, {
      from: TODAY,
      to: TODAY,
    });
    expect(statement.openingBalance).toBe(0);
    expect(statement.rows).toHaveLength(2);
    const csv = statementCsv(
      statement.rows.map((row) => ({
        date: String(row.entry.business_date),
        description: row.kind,
        reference: row.reference,
        debit: row.debit,
        credit: row.credit,
        balance: row.balance,
      })),
      DEFAULT_STATEMENT_ITEM_LABELS,
    );
    expect(csv.split('\r\n')[0]).toBe(
      'date,description,reference,debit,credit,balance',
    );
    expect(csv).toContain(',payment,TX-RANGE,');
  });

  it('receivePayment enforces dates, amounts and idempotency', async () => {
    const { db, ctx } = await setup('payments');
    const ali = await customer(db);
    await expect(
      receivePayment(
        db,
        {
          paymentId: newId(),
          customerId: ali.id,
          amount: 0,
          method: 'cash',
          date: TODAY,
        },
        ctx,
        { role: 'owner', today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'amount' });
    await expect(
      receivePayment(
        db,
        {
          paymentId: newId(),
          customerId: ali.id,
          amount: 100,
          method: 'cash',
          date: '2020-01-01',
        },
        ctx,
        { role: 'owner', today: TODAY, now: NOW },
      ),
    ).rejects.toBeInstanceOf(PaymentError);
    const cashierDate = businessDate(NOW - 86_400_000, TZ);
    await expect(
      receivePayment(
        db,
        {
          paymentId: newId(),
          customerId: ali.id,
          amount: 100,
          method: 'cash',
          date: cashierDate,
        },
        ctx,
        { role: 'cashier', today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'owner' });
    const first = await receivePayment(
      db,
      {
        paymentId: 'same-id',
        customerId: ali.id,
        amount: 100,
        method: 'cash',
        date: TODAY,
      },
      ctx,
      { role: 'owner', today: TODAY, now: NOW },
    );
    const again = await receivePayment(
      db,
      {
        paymentId: 'same-id',
        customerId: ali.id,
        amount: 999,
        method: 'cash',
        date: TODAY,
      },
      ctx,
      { role: 'owner', today: TODAY, now: NOW + 5 },
    );
    expect(again.id).toBe(first.id);
    expect(again.amount).toBe(100);
  });

  it('promises reject past dates and zero amounts', async () => {
    const { db } = await setup('promise-errors');
    const ali = await customer(db);
    await expect(
      createPromise(
        db,
        { customerId: ali.id, promisedOn: '2026-10-26', amount: null },
        'st-1',
        { today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'date' });
    await expect(
      createPromise(
        db,
        {
          customerId: ali.id,
          promisedOn: businessDate(NOW + 86_400_000, TZ),
          amount: 0,
        },
        'st-1',
        { today: TODAY, now: NOW },
      ),
    ).rejects.toBeInstanceOf(PromiseError);
  });

  it('creates, edits and deletes customers with a settled balance', async () => {
    const { db, ctx } = await setup('customer-edit');
    const ali = await customer(db);
    await expect(
      createCustomer(
        db,
        { name: 'Other', phone: '+923001234567' },
        'st-1',
        NOW,
      ),
    ).rejects.toBeInstanceOf(DuplicatePhoneError);
    const updated = await updateCustomer(
      db,
      ali.id,
      {
        name: 'Ali Raza',
        phone: '',
        address: 'Street 1',
        note: 'VIP',
        credit_limit: 500000,
        hard_limit: true,
      },
      ctx,
      NOW + 1000,
    );
    expect(updated).toMatchObject({
      name: 'Ali Raza',
      credit_limit: 500000,
      hard_limit: 1,
    });
    expect(
      await db.audit_log
        .where('[entity+entity_id]')
        .equals(['customers', ali.id])
        .toArray(),
    ).toMatchObject([{ action: 'credit_limit_change' }]);
    await createCustomerAccount(
      db,
      { name: 'Opening', phone: '', opening: 5000 },
      ctx,
      'st-1',
      NOW,
    );
    const opening = (await db.ledger_entries.toArray()).find(
      (e) => e.source_type === 'opening',
    );
    expect(opening).toMatchObject({ amount: 5000, party_type: 'customer' });
    await udhaarSale(db, ctx, ali.id, 100000);
    await expect(
      deleteCustomer(db, ali.id, 'st-1', NOW + 2000),
    ).rejects.toBeInstanceOf(CustomerBalanceError);
    await receivePayment(
      db,
      {
        paymentId: 'settle',
        customerId: ali.id,
        amount: 100000,
        method: 'cash',
        date: TODAY,
      },
      ctx,
      { role: 'owner', today: TODAY, now: NOW + 3000 },
    );
    await deleteCustomer(db, ali.id, 'st-1', NOW + 4000);
    expect((await db.customers.get(ali.id))?.deleted_at).not.toBeNull();
    const audit = (await db.audit_log.toArray()).find(
      (row) =>
        row.action === 'party_delete' &&
        row.entity === 'customers' &&
        row.entity_id === ali.id,
    );
    expect(audit).toMatchObject({ staff_id: 'st-1', device_id: 'dev-1' });
    const audits = await db.audit_log.count();
    await deleteCustomer(db, ali.id, 'st-1', NOW + 5000);
    expect(await db.audit_log.count()).toBe(audits);
    expect(String(audit?.before_json)).toContain('Ali');
  });
});

describe('udhaar branch coverage', () => {
  it('returns an empty chase list when nobody owes', async () => {
    const { db } = await setup('chase-empty');
    const list = await chaseList(db, { today: TODAY, now: NOW });
    expect(list.groups).toEqual([]);
    expect(list.total).toBe(0);
  });

  it('filters over limit and promises due, and sorts by age/activity', async () => {
    const { db, ctx } = await setup('filters');
    const ali = await customer(db, 'Ali', '');
    const bilal = await customer(db, 'Bilal', '');
    const charlie = await customer(db, 'Charlie', '');
    await udhaarSale(db, ctx, ali.id, 300000);
    await updateCustomer(
      db,
      ali.id,
      {
        name: 'Ali',
        phone: '',
        address: '',
        note: '',
        credit_limit: 100000,
        hard_limit: false,
      },
      ctx,
      NOW + 1000,
    );
    await createPromise(
      db,
      { customerId: bilal.id, promisedOn: TODAY, amount: null },
      'st-1',
      { today: TODAY, now: NOW },
    );
    expect(
      (await customerList(db, { today: TODAY, filter: 'over_limit' })).rows.map(
        (row) => row.customer.name,
      ),
    ).toEqual(['Ali']);
    expect(
      (
        await customerList(db, { today: TODAY, filter: 'promise_due' })
      ).rows.map((row) => row.customer.name),
    ).toEqual(['Bilal']);
    const names = async (
      sort: 'balance' | 'oldest' | 'name' | 'activity' | 'limit' | 'promise',
      direction?: 'asc' | 'desc',
    ) =>
      (await customerList(db, { today: TODAY, sort, direction })).rows.map(
        (row) => row.customer.name,
      );
    expect(await names('balance', 'desc')).toEqual(['Ali', 'Bilal', 'Charlie']);
    expect(await names('balance', 'asc')).toEqual(['Bilal', 'Charlie', 'Ali']);
    expect(await names('name', 'desc')).toEqual(['Charlie', 'Bilal', 'Ali']);
    expect(await names('oldest', 'asc')).toEqual(['Ali', 'Bilal', 'Charlie']);
    expect(await names('oldest', 'desc')).toEqual(['Ali', 'Bilal', 'Charlie']);
    expect(await names('limit', 'desc')).toEqual(['Ali', 'Bilal', 'Charlie']);
    expect(await names('limit', 'asc')).toEqual(['Ali', 'Bilal', 'Charlie']);
    expect(await names('promise', 'asc')).toEqual(['Bilal', 'Ali', 'Charlie']);
    expect(await names('promise', 'desc')).toEqual(['Bilal', 'Ali', 'Charlie']);
    expect(await names('activity', 'desc')).toHaveLength(3);
    expect(charlie.id).toBeTruthy();
    const csv = customersCsv(
      (await customerList(db, { today: TODAY })).rows,
      TZ,
      NOW,
    );
    expect(csv).toContain('Ali,,,3000');
    expect(csv).toContain('1000');
  });

  it('rejects invalid payment methods, missing customers and future dates', async () => {
    const { db, ctx } = await setup('payment-errors');
    const ali = await customer(db);
    await expect(
      receivePayment(
        db,
        {
          paymentId: newId(),
          customerId: ali.id,
          amount: 100,
          method: 'nope' as 'cash',
          date: TODAY,
        },
        ctx,
        { role: 'owner', today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'method' });
    await expect(
      receivePayment(
        db,
        {
          paymentId: newId(),
          customerId: 'missing',
          amount: 100,
          method: 'cash',
          date: TODAY,
        },
        ctx,
        { role: 'owner', today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'customer' });
    await expect(
      receivePayment(
        db,
        {
          paymentId: newId(),
          customerId: ali.id,
          amount: 100,
          method: 'cash',
          date: businessDate(NOW + 86_400_000, TZ),
        },
        ctx,
        { role: 'owner', today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'date' });
    await db.customers.update(ali.id, { deleted_at: NOW });
    await expect(
      receivePayment(
        db,
        {
          paymentId: newId(),
          customerId: ali.id,
          amount: 100,
          method: 'cash',
          date: TODAY,
        },
        ctx,
        { role: 'owner', today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'customer' });
  });

  it('handles promises for missing customers and refresh with nothing to do', async () => {
    const { db, ctx } = await setup('promise-missing');
    await expect(
      createPromise(
        db,
        {
          customerId: 'missing',
          promisedOn: TODAY,
          amount: null,
        },
        'st-1',
        { today: TODAY, now: NOW },
      ),
    ).rejects.toMatchObject({ code: 'customer' });
    expect(
      await refreshPromises(db, { today: TODAY, now: NOW, actor: 'st-1' }),
    ).toBe(0);
    const ali = await customer(db);
    await udhaarSale(db, ctx, ali.id, 100000);
    await createPromise(
      db,
      {
        customerId: ali.id,
        promisedOn: businessDate(NOW + 7 * 86_400_000, TZ),
        amount: null,
      },
      'st-1',
      { today: TODAY, now: NOW },
    );
    expect(
      await refreshPromises(db, { today: TODAY, now: NOW, actor: 'st-1' }),
    ).toBe(0);
  });

  it('statement shows voided bills in the UI and leaves them out of exports', async () => {
    const { db, ctx } = await setup('statement-kinds');
    const ali = await customer(db, 'Ali', '+923001234567', 'Ali Raza');
    const product = await saveNewProduct(
      db,
      { name_en: 'Thing', price: 300000, opening_milli: 10000 },
      ctx,
      { now: NOW },
    );
    const cart = {
      ...addProduct(emptyCart('c1'), product, 1000, 'avg'),
      customer_id: ali.id,
    };
    const saleId = 'kinds-sale';
    await completeSale(
      db,
      sale(cart, [{ method: 'udhaar', amount: 300000 }], { saleId }),
      ctx,
      NOW,
    );
    const line = (await db.sale_lines
      .where('sale_id')
      .equals(saleId)
      .first()) as { id: string };
    await refundSale(
      db,
      {
        refundId: 'kinds-refund',
        saleId,
        lines: [{ saleLineId: line.id, qtyMilli: 1000, restock: false }],
        reason: 'Faulty',
        method: 'cash',
      },
      ctx,
      NOW + 1000,
    );
    const voidSaleId = 'kinds-void-sale';
    const voidCart = {
      ...addProduct(emptyCart('c2'), product, 1000, 'avg'),
      customer_id: ali.id,
    };
    await completeSale(
      db,
      sale(voidCart, [{ method: 'udhaar', amount: 300000 }], {
        saleId: voidSaleId,
      }),
      ctx,
      NOW + 2000,
    );
    await voidSale(
      db,
      { voidId: 'kinds-void', saleId: voidSaleId, reason: 'Wrong item' },
      ctx,
      NOW + 3000,
    );
    await db.ledger_entries.add({
      id: 'adjustment',
      party_type: 'customer',
      party_id: ali.id,
      amount: 5000,
      source_type: 'adjustment',
      source_id: null,
      note: 'Manual fix',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 4000,
    });
    const ui = await customerStatement(db, ali.id);
    expect(ui.rows.map((row) => row.kind)).toEqual([
      'adjustment',
      'void',
      'sale',
      'refund',
      'sale',
    ]);
    expect(ui.rows.map((row) => row.voided)).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
    expect(ui.rows[3]?.invoiceNo).toBe('A-A-1');

    const exported = await customerStatement(
      db,
      ali.id,
      undefined,
      Number.POSITIVE_INFINITY,
      false,
      false,
    );
    expect(exported.rows.map((row) => row.kind)).toEqual([
      'adjustment',
      'refund',
      'sale',
    ]);
    expect(exported.rows.some((row) => row.kind === 'void')).toBe(false);
    expect(exported.rows.some((row) => row.voided)).toBe(false);

    const later = await customerStatement(db, ali.id, {
      from: businessDate(NOW + 5 * 86_400_000, TZ),
      to: businessDate(NOW + 6 * 86_400_000, TZ),
    });
    expect(later.rows).toEqual([]);
    expect(later.openingBalance).toBe(5000);
    const chase = await chaseList(db, { today: TODAY, now: NOW });
    const chaseCsvText = chaseCsv(chase, (key) => key);
    expect(chaseCsvText.split('\r\n')[0]).toBe(
      'group,name,contact_name,phone,balance,age_days,last_payment',
    );
    expect(reminderLink('not-a-phone', 'x')).toBeNull();
  });

  it('marks a voided bill in the UI while pages and ranges can omit it', async () => {
    const { db, ctx } = await setup('statement-void');
    const ali = await customer(db);
    const normalSale = await udhaarSale(db, ctx, ali.id, 100000);
    const voidedSale = await udhaarSale(
      db,
      ctx,
      ali.id,
      300000,
      NOW - 86_400_000,
      'Voided item',
    );
    await voidSale(
      db,
      { voidId: 'statement-void', saleId: voidedSale, reason: 'Wrong item' },
      ctx,
      NOW + 2000,
    );

    const ui = await customerStatement(
      db,
      ali.id,
      undefined,
      Number.POSITIVE_INFINITY,
    );
    expect(ui.rows.map((row) => row.kind)).toEqual(['void', 'sale', 'sale']);
    expect(ui.rows.map((row) => row.voided)).toEqual([false, false, true]);
    expect(ui.rows.map((row) => row.balance)).toEqual([100000, 400000, 300000]);
    expect(ui.balance).toBe(100000);

    const exported = await customerStatement(
      db,
      ali.id,
      undefined,
      Number.POSITIVE_INFINITY,
      false,
      false,
    );
    expect(exported.rows.map((row) => row.saleId)).toEqual([normalSale]);
    expect(exported.rows[0]?.balance).toBe(100000);
    expect(exported.openingBalance).toBe(0);

    // The export page filters before the limit so `hasMore` counts only rows
    // that will actually be written.
    const uiPage = await customerStatement(db, ali.id, undefined, 2);
    expect(uiPage.rows.map((row) => row.kind)).toEqual(['void', 'sale']);
    expect(uiPage.hasMore).toBe(true);
    const exportPage = await customerStatement(
      db,
      ali.id,
      undefined,
      2,
      false,
      false,
    );
    expect(exportPage.rows.map((row) => row.saleId)).toEqual([normalSale]);
    expect(exportPage.hasMore).toBe(false);

    const yesterday = businessDate(NOW - 86_400_000, TZ);
    const oldUi = await customerStatement(db, ali.id, {
      from: yesterday,
      to: yesterday,
    });
    expect(oldUi.rows.map((row) => [row.kind, row.voided])).toEqual([
      ['sale', true],
    ]);
    expect(oldUi.openingBalance).toBe(0);
    const oldExport = await customerStatement(
      db,
      ali.id,
      { from: yesterday, to: yesterday },
      Number.POSITIVE_INFINITY,
      false,
      false,
    );
    expect(oldExport.rows).toEqual([]);
    expect(oldExport.openingBalance).toBe(0);

    const todayUi = await customerStatement(db, ali.id, {
      from: TODAY,
      to: TODAY,
    });
    expect(todayUi.rows.map((row) => row.kind)).toEqual(['void', 'sale']);
    expect(todayUi.rows.map((row) => row.balance)).toEqual([100000, 400000]);
    expect(todayUi.openingBalance).toBe(300000);
    const todayExport = await customerStatement(
      db,
      ali.id,
      { from: TODAY, to: TODAY },
      Number.POSITIVE_INFINITY,
      false,
      false,
    );
    expect(todayExport.rows.map((row) => row.saleId)).toEqual([normalSale]);
    expect(todayExport.rows[0]?.balance).toBe(100000);
    expect(todayExport.openingBalance).toBe(0);
  });

  it('returns an empty statement for a customer with no ledger', async () => {
    const { db } = await setup('statement-empty');
    expect(await customerStatement(db, 'missing')).toEqual({
      rows: [],
      openingBalance: 0,
      balance: 0,
      lastPaymentAt: null,
      hasMore: false,
    });
  });
});
