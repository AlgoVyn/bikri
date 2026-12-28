import type { BikriDb } from '@bikri/db';
import type { RasterSource } from '@bikri/printer';
import { getFile } from './fileCache.ts';
import type { LogoData } from './setup.ts';

/** Local colour logo bitmap for previews/A4/thermal and the `shop.logo_key` it came from. */
export const LOGO_BITMAP_KEY = 'logo_bitmap';
export const LOGO_BITMAP_SOURCE_KEY = 'logo_bitmap_key';

type LogoBitmap = LogoData['bitmap'];

/** In-memory bitmap cache: a source-keyed read avoids re-reading the 600 KB blob. */
const shopLogoCache = new WeakMap<
  BikriDb,
  { sourceKey: string; bitmap: RasterSource }
>();

export type EnsureLogoBitmapDeps = {
  /** Local cache or remote download of the shop's PNG for `key`. */
  readBlob?: (db: BikriDb, key: string) => Promise<Blob | null>;
  /** Convert the stored PNG into the color RGBA bitmap. */
  convert?: (blob: Blob) => Promise<LogoBitmap>;
  /** Default true. Print/preview paths disable this so a missing logo never stalls on HTTP. */
  allowNetwork?: boolean;
};

async function readLogoBlob(
  db: BikriDb,
  key: string,
  allowNetwork: boolean,
): Promise<Blob | null> {
  const cached = await getFile(db.tenantId, key);
  if (cached !== null) return cached;
  // A locally chosen logo waits in `file_queue` until uploaded/failed; keep its
  // colour PNG available for the one-time grey→colour bitmap upgrade even offline.
  const sha =
    key.startsWith('shop/logo-') && key.endsWith('.png')
      ? key.slice('shop/logo-'.length, -'.png'.length)
      : null;
  if (sha !== null) {
    const match = await db.file_queue
      .filter((entry) => entry.kind === 'logo' && entry.sha256 === sha)
      .first();
    if (match) return match.blob;
  }
  if (!allowNetwork) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false)
    return null;
  const { fetchRemoteFile } = await import('../sync/files.ts');
  return fetchRemoteFile(db, key);
}

async function convertLogoBlob(blob: Blob): Promise<LogoBitmap> {
  const { processLogo } = await import('../lib/logo.ts');
  const file = new File([blob], 'shop-logo.png', { type: 'image/png' });
  return (await processLogo(file)).bitmap;
}

/**
 * Keeps the local thermal bitmap in step with the shop's synced `logo_key`.
 *
 * `kv.logo_bitmap` is local-only, while `shop.logo_key` syncs to every till and the
 * PNG lives in R2. A till that did not upload the logo (or restored/re-enrolled its
 * database) therefore has the setting but no bitmap until this repairs it from the
 * cached/downloaded PNG. Offline or failed reads leave an existing bitmap untouched.
 */
export async function ensureShopLogoBitmap(
  db: BikriDb,
  deps: EnsureLogoBitmapDeps = {},
): Promise<boolean> {
  const [shop, bitmapRow, sourceRow] = await Promise.all([
    db.shop.get('shop'),
    db.kv.get(LOGO_BITMAP_KEY),
    db.kv.get(LOGO_BITMAP_SOURCE_KEY),
  ]);
  const logoKey =
    typeof shop?.logo_key === 'string' && shop.logo_key !== ''
      ? shop.logo_key
      : null;
  if (logoKey === null) {
    if (bitmapRow === undefined && sourceRow === undefined) return false;
    await db.transaction('rw', db.kv, async () => {
      await db.kv.delete(LOGO_BITMAP_KEY);
      await db.kv.delete(LOGO_BITMAP_SOURCE_KEY);
    });
    shopLogoCache.delete(db);
    return true;
  }
  const sourceKey =
    typeof sourceRow?.value === 'string' ? sourceRow.value : null;
  const stored = bitmapRow?.value as RasterSource | undefined;
  const hasColor =
    stored?.format === 'rgba' &&
    Number.isInteger(stored.width) &&
    Number.isInteger(stored.height) &&
    stored.width > 0 &&
    stored.height > 0 &&
    stored.data.length === stored.width * stored.height * 4;
  if (hasColor && sourceKey === logoKey) return false;

  let blob: Blob | null;
  try {
    const allowNetwork = deps.allowNetwork !== false;
    blob = await (
      deps.readBlob ??
      ((target, key) => readLogoBlob(target, key, allowNetwork))
    )(db, logoKey);
  } catch {
    return false;
  }
  if (blob === null) return false;
  let bitmap: LogoBitmap;
  try {
    bitmap = await (deps.convert ?? convertLogoBlob)(blob);
  } catch {
    // Corrupt or unsupported image: keep any previous bitmap.
    return false;
  }
  return db.transaction('rw', [db.shop, db.kv], async () => {
    // The shop row may have changed while the PNG was downloading/decoding.
    const current = await db.shop.get('shop');
    if (String(current?.logo_key ?? '') !== logoKey) return false;
    await db.kv.bulkPut([
      { key: LOGO_BITMAP_KEY, value: bitmap },
      { key: LOGO_BITMAP_SOURCE_KEY, value: logoKey },
    ]);
    shopLogoCache.delete(db);
    return true;
  });
}

/**
 * Reads the printer bitmap, lazily repairing it from a locally cached synced PNG
 * when absent. Never waits on the network: the Gate/SyncEngine background repair
 * downloads a missing R2 file so printing cannot stall for the HTTP timeout.
 */
export async function shopLogoBitmap(
  db: BikriDb,
): Promise<RasterSource | null> {
  const sourceKey = (await db.kv.get(LOGO_BITMAP_SOURCE_KEY))?.value;
  const cacheKey = typeof sourceKey === 'string' ? sourceKey : null;
  if (cacheKey !== null) {
    const cached = shopLogoCache.get(db);
    if (cached?.sourceKey === cacheKey) return cached.bitmap;
  }
  const stored = (await db.kv.get(LOGO_BITMAP_KEY))?.value as
    | RasterSource
    | undefined;
  if (stored?.format === 'rgba') {
    if (cacheKey !== null)
      shopLogoCache.set(db, { sourceKey: cacheKey, bitmap: stored });
    return stored;
  }
  if (stored) {
    const shop = await db.shop.get('shop');
    if (typeof shop?.logo_key !== 'string' || shop.logo_key === '') {
      return stored;
    }
  }
  // Legacy grey bitmaps still print, but color-capable outputs need the RGBA
  // converted from the PNG. Stay cache/queue-only here so printing never stalls.
  await ensureShopLogoBitmap(db, { allowNetwork: false });
  const repairedRow = await db.kv.get(LOGO_BITMAP_KEY);
  const repairedSource = await db.kv.get(LOGO_BITMAP_SOURCE_KEY);
  const repaired = repairedRow?.value as RasterSource | undefined;
  const result = repaired ?? stored ?? null;
  if (result?.format === 'rgba' && typeof repairedSource?.value === 'string')
    shopLogoCache.set(db, {
      sourceKey: repairedSource.value,
      bitmap: result,
    });
  return result;
}
