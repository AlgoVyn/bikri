import { BASE_PATH } from '@bikri/core';

/**
 * Local copies of shop files (01 §PWA): Cache Storage `bikri-files`, cache-first, max 2,000
 * entries (oldest dropped). Keys carry the tenant so two shops on one browser never share a
 * photo even when their relative keys collide (D-073, D-092). T-033 fills it from the server.
 */
export const FILE_CACHE = 'bikri-files';
export const FILE_CACHE_MAX = 2000;

type FileReadyListener = (tenantId: string, key: string) => void;
const FILE_READY = new Set<FileReadyListener>();
const FILE_READY_BY_KEY = new Map<string, Set<() => void>>();

/** Called after a file is in Cache Storage so mounted previews can retry a miss. */
export function subscribeFileReady(listener: FileReadyListener): () => void {
  FILE_READY.add(listener);
  return () => {
    FILE_READY.delete(listener);
  };
}

/** Key-indexed subscription so 40 mounted thumbnails do not fan out every file event (`M9`). */
export function subscribeFileReadyKey(
  tenantId: string,
  key: string,
  listener: () => void,
): () => void {
  const composite = `${tenantId}\u0000${key}`;
  let bucket = FILE_READY_BY_KEY.get(composite);
  if (bucket === undefined) {
    bucket = new Set();
    FILE_READY_BY_KEY.set(composite, bucket);
  }
  bucket.add(listener);
  return () => {
    const set = FILE_READY_BY_KEY.get(composite);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) FILE_READY_BY_KEY.delete(composite);
  };
}

function notifyFileReady(tenantId: string, key: string): void {
  for (const listener of FILE_READY) listener(tenantId, key);
  const bucket = FILE_READY_BY_KEY.get(`${tenantId}\u0000${key}`);
  if (bucket) for (const listener of bucket) listener();
}

/**
 * `cache.keys()` walks every entry. Start at zero and prune on the 50th put of a session,
 * then every 50: the first import no longer lists the whole cache for its first image.
 */
let putsSincePrune = 0;
const PRUNE_EVERY = 50;

async function pruneFileCache(cache: Cache): Promise<void> {
  const keys = await cache.keys();
  const drop = Math.max(0, keys.length - FILE_CACHE_MAX);
  if (drop === 0) return;
  await Promise.all(keys.slice(0, drop).map((old) => cache.delete(old)));
}

/** Synthetic request URL for a tenant's relative key (never fetched from the network). */
export function fileCacheUrl(tenantId: string, key: string): string {
  const path = key
    .split('/')
    .map((segment) => {
      if (segment === '.' || segment === '..')
        throw new Error('invalid file key');
      return encodeURIComponent(segment);
    })
    .join('/');
  return new URL(
    `${BASE_PATH}/__files/${encodeURIComponent(tenantId)}/${path}`,
    'https://bikri.local',
  ).href;
}

function storage(): CacheStorage | null {
  return typeof caches === 'undefined' ? null : caches;
}

/**
 * `caches.open` per put/get was a needless promise + lookup on every photo. Keyed by
 * the CacheStorage object so a test or browser swap never reuses the old cache.
 */
const CACHE_STORES = new WeakMap<CacheStorage, Map<string, Promise<Cache>>>();
function fileCacheStore(): Promise<Cache> | null {
  const store = storage();
  if (!store) return null;
  let byName = CACHE_STORES.get(store);
  if (byName === undefined) {
    byName = new Map();
    CACHE_STORES.set(store, byName);
  }
  let pending = byName.get(FILE_CACHE);
  if (pending === undefined) {
    pending = store.open(FILE_CACHE);
    byName.set(FILE_CACHE, pending);
    // A rejection (quota, private mode, a closed cache) must not be cached for the
    // page's lifetime: drop it so the next put/get can retry (SYNC-L4).
    void pending.catch(() => {
      if (byName?.get(FILE_CACHE) === pending) byName.delete(FILE_CACHE);
    });
  }
  return pending;
}

/**
 * Object URLs are content-addressed, so one URL per distinct photo can be reused
 * instead of re-reading Cache Storage on every virtualized tile mount. Keep a bounded
 * LRU: every URL retains its Blob in memory, and 2,000 photos × up to 150 KB could
 * otherwise reach the app's whole 300 MB memory budget (D-231).
 */
export const FILE_URL_CACHE_MAX = 200;
const FILE_URLS = new Map<string, Promise<string | null>>();
/** Mounted previews per cache key; eviction must not revoke an in-use URL. */
const FILE_REFS = new Map<string, number>();

const cacheKeyOf = (tenantId: string, key: string): string =>
  `${tenantId}\u0000${key}`;

/** Mark a mounted preview as using this key. Pair with `releaseFileUrl`. */
export function retainFileUrl(tenantId: string, key: string): void {
  const cacheKey = cacheKeyOf(tenantId, key);
  FILE_REFS.set(cacheKey, (FILE_REFS.get(cacheKey) ?? 0) + 1);
}

export function releaseFileUrl(tenantId: string, key: string): void {
  const cacheKey = cacheKeyOf(tenantId, key);
  const next = (FILE_REFS.get(cacheKey) ?? 0) - 1;
  if (next <= 0) {
    FILE_REFS.delete(cacheKey);
    evictOldestUrl();
  } else {
    FILE_REFS.set(cacheKey, next);
  }
}

function revokeWhenReady(pending: Promise<string | null>): void {
  void pending
    .then((url) => {
      if (url) URL.revokeObjectURL(url);
    })
    .catch(() => undefined);
}

function evictOldestUrl(): void {
  while (FILE_URLS.size > FILE_URL_CACHE_MAX) {
    let oldest: string | undefined;
    for (const key of FILE_URLS.keys()) {
      if ((FILE_REFS.get(key) ?? 0) === 0) {
        oldest = key;
        break;
      }
    }
    if (oldest === undefined) return;
    const pending = FILE_URLS.get(oldest);
    FILE_URLS.delete(oldest);
    if (pending !== undefined) revokeWhenReady(pending);
  }
}

export function fileUrlFor(
  tenantId: string,
  key: string,
  load: () => Promise<Blob | null>,
): Promise<string | null> {
  const cacheKey = cacheKeyOf(tenantId, key);
  const cached = FILE_URLS.get(cacheKey);
  if (cached !== undefined) {
    // A Map keeps insertion order; re-inserting marks this URL as most recently used.
    FILE_URLS.delete(cacheKey);
    FILE_URLS.set(cacheKey, cached);
    return cached;
  }
  let pending: Promise<string | null> | undefined;
  pending = load()
    .then((blob) => {
      if (!blob) {
        // A missing file may be uploaded or pulled later; do not cache the miss. Only
        // remove our own promise: a remount may already have stored a newer request.
        if (FILE_URLS.get(cacheKey) === pending) FILE_URLS.delete(cacheKey);
        return null;
      }
      return URL.createObjectURL(blob);
    })
    .catch((error: unknown) => {
      // A transient CacheStorage/network failure must not poison later mounts, but a
      // newer in-flight request for the same key owns the slot now.
      if (FILE_URLS.get(cacheKey) === pending) FILE_URLS.delete(cacheKey);
      throw error;
    });
  FILE_URLS.set(cacheKey, pending);
  evictOldestUrl();
  return pending;
}

export function clearFileUrls(tenantId?: string): void {
  const prefix = tenantId === undefined ? null : `${tenantId}\u0000`;
  for (const [key, pending] of FILE_URLS) {
    if (prefix !== null && !key.startsWith(prefix)) continue;
    FILE_URLS.delete(key);
    FILE_REFS.delete(key);
    revokeWhenReady(pending);
  }
  for (const key of FILE_REFS.keys()) {
    if (prefix === null || key.startsWith(prefix)) FILE_REFS.delete(key);
  }
}

export async function putFile(
  tenantId: string,
  key: string,
  blob: Blob,
): Promise<void> {
  const cache = await fileCacheStore();
  if (!cache) return;
  await cache.put(
    fileCacheUrl(tenantId, key),
    // A Blob is already a BodyInit; `arrayBuffer()` copied every photo for no reason.
    new Response(blob, {
      headers: { 'content-type': blob.type || 'application/octet-stream' },
    }),
  );
  notifyFileReady(tenantId, key);
  // Listing the cache on every image put is O(n) per image; at 2,000 entries a
  // 1,000-photo import walked the whole cache 1,000 times. Prune after 50 puts.
  putsSincePrune += 1;
  if (putsSincePrune >= PRUNE_EVERY) {
    putsSincePrune = 0;
    await pruneFileCache(cache);
  }
}

export async function getFile(
  tenantId: string,
  key: string,
): Promise<Blob | null> {
  const cache = await fileCacheStore();
  if (!cache) return null;
  const hit = await cache.match(fileCacheUrl(tenantId, key));
  return hit ? hit.blob() : null;
}

export async function deleteFile(tenantId: string, key: string): Promise<void> {
  const cacheKey = cacheKeyOf(tenantId, key);
  const pending = FILE_URLS.get(cacheKey);
  if (pending !== undefined) {
    FILE_URLS.delete(cacheKey);
    FILE_REFS.delete(cacheKey);
    revokeWhenReady(pending);
  }
  const cache = await fileCacheStore();
  if (!cache) return;
  await cache.delete(fileCacheUrl(tenantId, key));
}

/** "Leave this shop" (T-034): drop one tenant's cached files only. */
export async function clearTenantFiles(tenantId: string): Promise<void> {
  clearFileUrls(tenantId);
  const cache = await fileCacheStore();
  if (!cache) return;
  const prefix = fileCacheUrl(tenantId, '');
  const keys = (await cache.keys()).filter((req) => req.url.startsWith(prefix));
  await Promise.all(keys.map((req) => cache.delete(req)));
}
