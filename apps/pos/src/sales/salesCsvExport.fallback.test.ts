import { businessDate } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import { afterEach, describe, expect, it } from 'vitest';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, readyDb } from '../data/testShop.ts';
import { seedSampleDay } from '../dev/sampleDay.ts';
import {
  exportSalesCsv,
  type SalesCsvExportHandle,
  type SalesCsvRequest,
  SalesExportUnavailableError,
} from './salesCsvExport.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = businessDate(NOW, TZ);

describe('CSV fallback cancellation with the real sales history', () => {
  it('cancels a filtered history read before later tables or text, then retries', async () => {
    const db = await readyDb('csv-fallback-real');
    await addShop(db, { timezone: TZ });
    await seedSampleDay(db, TODAY, NOW);
    const request: SalesCsvRequest = {
      id: 1,
      tenantId: db.tenantId,
      range: { from: TODAY, to: TODAY },
      filter: {
        from: TODAY,
        to: TODAY,
        query: 'charger',
        sort: 'time',
      },
      version: 1,
      timeZone: TZ,
    };
    const accessed: string[] = [];
    let handle: SalesCsvExportHandle | null = null;
    let firstRead: Promise<unknown> | null = null;
    const source = {
      table(name: string) {
        accessed.push(name);
        const table = db.table(name);
        if (name !== 'sales') return table;
        return {
          where: (index: string) => {
            const collection = table.where(index);
            return {
              between: (...args: [string, string, boolean, boolean]) => ({
                toArray: () => {
                  const pending = collection.between(...args).toArray();
                  firstRead = pending;
                  queueMicrotask(() => handle?.cancel());
                  return pending;
                },
              }),
            };
          },
        } as unknown as typeof table;
      },
    } as unknown as BikriDb;
    handle = exportSalesCsv(request, {
      createWorker: () => {
        throw new SalesExportUnavailableError();
      },
      db: source,
    });
    await expect(handle.promise).rejects.toMatchObject({ name: 'AbortError' });
    // Wait for the cancelled history read itself to settle before checking what it
    // opened next; the public rejection alone happens before IndexedDB resolves.
    if (firstRead !== null) await firstRead;
    await Promise.resolve();
    await Promise.resolve();
    expect(accessed).toEqual(['sales']);

    const retry = exportSalesCsv(request, {
      createWorker: () => {
        throw new SalesExportUnavailableError();
      },
      db,
    });
    const csv = await retry.promise;
    expect(csv.split('\r\n')).toHaveLength(3);
    expect(accessed).toEqual(['sales']);
  });
});
