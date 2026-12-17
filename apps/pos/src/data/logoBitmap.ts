import type { BikriDb } from '@bikri/db';
import type { RasterSource } from '@bikri/printer';
import type { LogoData } from './setup.ts';

/** Local printer bitmap for the shop logo and the `shop.logo_key` it came from. */
export const LOGO_BITMAP_KEY = 'logo_bitmap';
export const LOGO_BITMAP_SOURCE_KEY = 'logo_bitmap_key';

type LogoBitmap = LogoData['bitmap'];

export type EnsureLogoBitmapDeps = {
  /** Local cache or remote download of the shop's PNG for `key`. */
  readBlob?: (db: BikriDb, key: string) => Promise<Blob | null>;
  /** Convert the stored PNG into the greyscale printer bitmap. */
  convert?: (blob: Blob) => Promise<LogoBitmap>;
  /** Default true. Print/preview paths disable this so a missing logo never stalls on HTTP. */
  allowNetwork?: boolean;
};

async function readLogoBlob(
  db: BikriDb,
  key: string,
  allowNetwork: boolean,
): Promise<Blob | null> {
  const { getFile } = await import('./fileCache.ts');
  const cached = await getFile(db.tenantId, key);
  if (cached !== null) return cached;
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
    return true;
  }
  const sourceKey =
    typeof sourceRow?.value === 'string' ? sourceRow.value : null;
  if (bitmapRow !== undefined && sourceKey === logoKey) return false;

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
  const stored = (await db.kv.get(LOGO_BITMAP_KEY))?.value;
  if (stored) return stored as RasterSource;
  await ensureShopLogoBitmap(db, { allowNetwork: false });
  const repaired = (await db.kv.get(LOGO_BITMAP_KEY))?.value;
  return (repaired as RasterSource | undefined) ?? null;
}
