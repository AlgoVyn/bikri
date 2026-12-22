import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureShopLogoBitmap,
  LOGO_BITMAP_KEY,
  LOGO_BITMAP_SOURCE_KEY,
  shopLogoBitmap,
} from './logoBitmap.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, readyDb } from './testShop.ts';

afterEach(dropTestDbs);

const bitmap = {
  width: 2,
  height: 1,
  data: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]),
  format: 'rgba' as const,
};
const legacyGray = {
  width: 2,
  height: 1,
  data: new Uint8Array([0, 255]),
  format: 'gray' as const,
};
const logoKey = 'shop/logo-abc.png';

async function shop(prefix: string, extra: Record<string, unknown> = {}) {
  const db = await readyDb(prefix);
  await addShop(db, { logo_key: logoKey, ...extra });
  return db;
}

describe('shop logo bitmap repair', () => {
  it('restores a missing bitmap from the synced logo_key and cached/remote PNG', async () => {
    const db = await shop('logo-missing');
    const readBlob = vi.fn(async (_db, key: string) => {
      expect(key).toBe(logoKey);
      return new Blob(['png'], { type: 'image/png' });
    });
    const convert = vi.fn(async () => bitmap);
    expect(await ensureShopLogoBitmap(db, { readBlob, convert })).toBe(true);
    expect(readBlob).toHaveBeenCalledTimes(1);
    expect(convert).toHaveBeenCalledTimes(1);
    expect((await db.kv.get(LOGO_BITMAP_KEY))?.value).toMatchObject({
      width: 2,
      height: 1,
      format: 'rgba',
    });
    expect((await db.kv.get(LOGO_BITMAP_SOURCE_KEY))?.value).toBe(logoKey);
    // A second call is a cheap no-op and makes no file read.
    expect(await ensureShopLogoBitmap(db, { readBlob, convert })).toBe(false);
    expect(readBlob).toHaveBeenCalledTimes(1);
  });

  it('refreshes a bitmap whose source key differs from the shop logo_key', async () => {
    const db = await shop('logo-stale');
    const old = { ...bitmap, width: 1 };
    await db.kv.bulkPut([
      { key: LOGO_BITMAP_KEY, value: old },
      { key: LOGO_BITMAP_SOURCE_KEY, value: 'shop/logo-old.png' },
    ]);
    expect(
      await ensureShopLogoBitmap(db, {
        readBlob: async () => new Blob(['new'], { type: 'image/png' }),
        convert: async () => bitmap,
      }),
    ).toBe(true);
    expect((await db.kv.get(LOGO_BITMAP_KEY))?.value).toMatchObject({
      width: 2,
    });
    expect((await db.kv.get(LOGO_BITMAP_SOURCE_KEY))?.value).toBe(logoKey);
  });

  it('upgrades a legacy grey bitmap to colour from the cached PNG or queued upload', async () => {
    const db = await shop('logo-grey');
    await db.kv.bulkPut([
      { key: LOGO_BITMAP_KEY, value: legacyGray },
      { key: LOGO_BITMAP_SOURCE_KEY, value: logoKey },
    ]);
    const readBlob = vi.fn(
      async () => new Blob(['png'], { type: 'image/png' }),
    );
    expect(
      await ensureShopLogoBitmap(db, {
        readBlob,
        convert: async () => bitmap,
      }),
    ).toBe(true);
    expect(readBlob).toHaveBeenCalledTimes(1);
    expect((await db.kv.get(LOGO_BITMAP_KEY))?.value).toMatchObject({
      format: 'rgba',
    });
    const upgraded = (await db.kv.get(LOGO_BITMAP_KEY))?.value as
      | { data: ArrayLike<number> }
      | undefined;
    expect(upgraded).toBeDefined();
    expect(Array.from(upgraded?.data ?? [])).toEqual([...bitmap.data]);
    // Once RGBA, the same source key is a no-op.
    expect(
      await ensureShopLogoBitmap(db, {
        readBlob,
        convert: async () => bitmap,
      }),
    ).toBe(false);
    expect(readBlob).toHaveBeenCalledTimes(1);
  });

  it('reads a queued logo blob when the cache has no PNG', async () => {
    const db = await shop('logo-queued');
    await db.kv.bulkPut([
      { key: LOGO_BITMAP_KEY, value: legacyGray },
      { key: LOGO_BITMAP_SOURCE_KEY, value: logoKey },
    ]);
    await db.file_queue.add({
      kind: 'logo',
      target_id: 'shop',
      blob: new Blob(['png'], { type: 'image/png' }),
      sha256: 'abc',
      status: 'pending',
    });
    let converted = false;
    expect(
      await ensureShopLogoBitmap(db, {
        convert: async () => {
          converted = true;
          return bitmap;
        },
      }),
    ).toBe(true);
    expect(converted).toBe(true);
    expect((await db.kv.get(LOGO_BITMAP_KEY))?.value).toMatchObject({
      format: 'rgba',
    });
  });

  it('keeps the existing bitmap when download or conversion fails', async () => {
    const db = await shop('logo-fail');
    await db.kv.put({ key: LOGO_BITMAP_KEY, value: legacyGray });
    await db.kv.put({
      key: LOGO_BITMAP_SOURCE_KEY,
      value: 'shop/logo-old.png',
    });
    expect(
      await ensureShopLogoBitmap(db, {
        readBlob: async () => null,
        convert: async () => ({ ...bitmap, width: 9 }),
      }),
    ).toBe(false);
    expect((await db.kv.get(LOGO_BITMAP_KEY))?.value).toMatchObject({
      width: 2,
    });
    expect(
      await ensureShopLogoBitmap(db, {
        readBlob: async () => new Blob(['bad'], { type: 'image/png' }),
        convert: async () => {
          throw new Error('bad image');
        },
      }),
    ).toBe(false);
    expect((await db.kv.get(LOGO_BITMAP_KEY))?.value).toMatchObject({
      width: 2,
    });
    expect((await db.kv.get(LOGO_BITMAP_SOURCE_KEY))?.value).toBe(
      'shop/logo-old.png',
    );
  });

  it('removes the bitmap when the shop no longer has a logo_key', async () => {
    const db = await shop('logo-removed', { logo_key: null });
    await db.kv.bulkPut([
      { key: LOGO_BITMAP_KEY, value: legacyGray },
      { key: LOGO_BITMAP_SOURCE_KEY, value: logoKey },
    ]);
    expect(await ensureShopLogoBitmap(db)).toBe(true);
    expect(await db.kv.get(LOGO_BITMAP_KEY)).toBeUndefined();
    expect(await db.kv.get(LOGO_BITMAP_SOURCE_KEY)).toBeUndefined();
    expect(await ensureShopLogoBitmap(db)).toBe(false);
  });

  it('does not overwrite a logo_key that changed while the PNG was loading', async () => {
    const db = await shop('logo-race');
    const readBlob = vi.fn(async () => {
      await db.shop.update('shop', { logo_key: 'shop/logo-newer.png' });
      return new Blob(['png'], { type: 'image/png' });
    });
    expect(
      await ensureShopLogoBitmap(db, {
        readBlob,
        convert: async () => bitmap,
      }),
    ).toBe(false);
    expect(await db.kv.get(LOGO_BITMAP_KEY)).toBeUndefined();
    expect(await db.kv.get(LOGO_BITMAP_SOURCE_KEY)).toBeUndefined();
  });

  it('returns the stored bitmap and repairs an absent one without touching the network', async () => {
    const db = await shop('logo-read');
    await db.kv.put({ key: LOGO_BITMAP_KEY, value: bitmap });
    expect(await shopLogoBitmap(db)).toMatchObject({
      width: 2,
      format: 'rgba',
    });
    await db.kv.delete(LOGO_BITMAP_KEY);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await shopLogoBitmap(db)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
