import { businessDate } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReportBundle } from '../data/reportBundle.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, readyDb } from '../data/testShop.ts';
import { seedSampleDay } from '../dev/sampleDay.ts';
import {
  enqueueReport,
  type ReportWorkerRequest,
  type ReportWorkerResponse,
} from './reportWorker.ts';

const workerState = vi.hoisted(() => ({ db: null as BikriDb | null }));

vi.mock('../workerDb.ts', () => ({
  dbFor: () => workerState.db,
  dropDb: vi.fn(),
}));

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = businessDate(NOW, TZ);

async function voidedShop(prefix: string) {
  const db = await readyDb(prefix);
  await addShop(db, { timezone: TZ });
  await seedSampleDay(db, TODAY, NOW);
  const sale = await db.sales.toCollection().first();
  if (!sale) throw new Error('sample sale missing');
  await db.sale_voids.add({
    id: `void-${prefix}`,
    sale_id: sale.id,
    staff_id: 'st-1',
    device_id: 'dev-1',
    branch_id: 'br-1',
    business_date: TODAY,
    created_at: NOW + 100,
    reason: 'review probe',
  } as never);
  workerState.db = db;
  return { db, voided: Number(sale.total) };
}

function versions(value = 1): ReportWorkerRequest['versions'] {
  return {
    sales: value,
    stock: value,
    udhaar: value,
    dayClose: value,
    expense: value,
    meta: value,
  };
}

function request(
  id: number,
  tenantId: string,
  options: ReportWorkerRequest['options'],
  version = 1,
  overrides: Partial<ReportWorkerRequest['versions']> = {},
): ReportWorkerRequest {
  return {
    kind: 'report',
    id,
    tenantId,
    range: { from: TODAY, to: TODAY },
    options: {
      now: NOW,
      today: TODAY,
      timeZone: TZ,
      ...options,
    },
    versions: { ...versions(version), ...overrides },
  };
}

async function send(
  tenantId: string,
  id: number,
  options: ReportWorkerRequest['options'],
  version = 1,
  overrides: Partial<ReportWorkerRequest['versions']> = {},
): Promise<ReportBundle> {
  const message = request(id, tenantId, options, version, overrides);
  return new Promise<ReportBundle>((resolve, reject) => {
    enqueueReport(message, (response: ReportWorkerResponse) => {
      if (response.id !== id) return;
      // The browser worker structured-clones every reply; keep that boundary here.
      const cloned = structuredClone(response);
      if (cloned.error !== undefined) reject(new Error(cloned.error));
      else if (cloned.bundle !== undefined) resolve(cloned.bundle);
      else reject(new Error('empty report bundle'));
    });
  });
}

function staffRow(bundle: ReportBundle) {
  return bundle.staff.find((row) => row.staffId === 'st-1');
}

describe('real report worker section cache', () => {
  it('reuses the cold Summary scan until the worker data version changes', async () => {
    const tenant = 'worker-summary-first';
    const { db, voided } = await voidedShop(tenant);
    const lines = vi.spyOn(db.sale_lines, 'where');
    const summary = await send(tenant, 1, { summaryOnly: true });
    expect(summary.products.rows).toEqual([]);
    expect(summary.staff).toEqual([]);
    expect(lines).toHaveBeenCalledTimes(1);

    const products = await send(tenant, 2, { detail: ['products'] });
    const staff = await send(tenant, 3, { detail: ['staff'] });
    expect(products.products.rows.length).toBeGreaterThan(0);
    expect(staffRow(staff)).toMatchObject({ voids: 1, voided });
    expect(lines).toHaveBeenCalledTimes(1);

    const next = await send(tenant, 4, { detail: ['products', 'staff'] }, 2);
    expect(next.products).toEqual(products.products);
    expect(next.staff).toEqual(staff.staff);
    expect(lines).toHaveBeenCalledTimes(2);
  });

  it('keeps void counts stable across overlapping Staff and Products requests', async () => {
    const { voided } = await voidedShop('worker-voids-staff-first');
    const tenant = 'worker-voids-staff-first';
    let id = 1;
    const staff = await send(tenant, id++, { detail: ['staff'] });
    expect(staffRow(staff)).toMatchObject({ voids: 1, voided });

    const staffAgain = await send(tenant, id++, { detail: ['staff'] });
    expect(staffRow(staffAgain)).toMatchObject({ voids: 1, voided });

    const combined = await send(tenant, id++, {
      detail: ['products', 'staff'],
    });
    expect(staffRow(combined)).toMatchObject({ voids: 1, voided });

    const staffAfter = await send(tenant, id++, { detail: ['staff'] });
    expect(staffRow(staffAfter)).toMatchObject({ voids: 1, voided });

    const advanced = await send(tenant, id++, { detail: ['staff'] }, 2);
    expect(staffRow(advanced)).toMatchObject({ voids: 1, voided });
  });

  it('invalidates only the domain sections a version bump touches', async () => {
    const tenant = 'worker-domain-scoped';
    const { db } = await voidedShop(tenant);
    const saleLineReads = vi.spyOn(db.sale_lines, 'where');
    const categoryReads = vi.spyOn(db.categories, 'toArray');
    const summary = await send(tenant, 1, { summaryOnly: true });
    const linesAfterSummary = saleLineReads.mock.calls.length;
    expect(linesAfterSummary).toBeGreaterThan(0);

    const products = await send(tenant, 2, { detail: ['products'] });
    expect(products.products.rows.length).toBeGreaterThan(0);
    expect(saleLineReads.mock.calls.length).toBe(linesAfterSummary);
    const categoryReadsBefore = categoryReads.mock.calls.length;
    expect(categoryReadsBefore).toBeGreaterThan(0);

    // A stock-only version bump recomputes Products, while Summary and the sale
    // aggregate cache remain valid (no new sale_lines read).
    await send(tenant, 3, { detail: ['products'] }, 1, { stock: 2 });
    expect(categoryReads.mock.calls.length).toBeGreaterThan(
      categoryReadsBefore,
    );
    const linesAfterStock = saleLineReads.mock.calls.length;
    expect(linesAfterStock).toBe(linesAfterSummary);

    const summaryAgain = await send(tenant, 4, { summaryOnly: true }, 1, {
      stock: 2,
    });
    expect(summaryAgain).toEqual(summary);
    expect(saleLineReads.mock.calls.length).toBe(linesAfterStock);
  });

  it('keeps void counts stable when Products and Staff are requested first', async () => {
    const { voided } = await voidedShop('worker-voids-combined-first');
    const tenant = 'worker-voids-combined-first';
    let id = 1;
    const combined = await send(tenant, id++, {
      detail: ['products', 'staff'],
    });
    expect(staffRow(combined)).toMatchObject({ voids: 1, voided });

    const products = await send(tenant, id++, { detail: ['products'] });
    expect(products.staff).toEqual([]);

    const staffAfter = await send(tenant, id++, { detail: ['staff'] });
    expect(staffRow(staffAfter)).toMatchObject({ voids: 1, voided });

    const combinedAgain = await send(tenant, id++, {
      detail: ['products', 'staff'],
    });
    expect(staffRow(combinedAgain)).toMatchObject({ voids: 1, voided });
  });
});
