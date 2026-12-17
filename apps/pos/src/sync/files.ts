/** File queue upload and download (T-033, 04 §3.5–3.6). R2 keys get the tenant prefix on the server. */
import { API_BASE, APP_VERSION, CLIENT_SCHEMA_VERSION } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import { putFile } from '../data/fileCache.ts';
import {
  deviceToken,
  OfflineError,
  REQUEST_TIMEOUT_MS,
  SyncHttpError,
} from './client.ts';

/** Uploads pending photos/logos; a 4xx marks the entry failed, network errors leave it pending. */
export async function uploadQueued(
  db: BikriDb,
  max = 30,
  shouldYield?: () => boolean,
): Promise<number> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return uploadQueuedUnlocked(db, max, shouldYield);
  // Two tabs must not upload the same blob and charge file_bytes twice (POS-M6).
  return locks.request(
    `bikri-files-${db.tenantId}`,
    { ifAvailable: true },
    async (lock) => (lock ? uploadQueuedUnlocked(db, max, shouldYield) : 0),
  );
}

async function uploadQueuedUnlocked(
  db: BikriDb,
  max: number,
  shouldYield?: () => boolean,
): Promise<number> {
  const token = await deviceToken(db);
  if (!token) return 0;
  const pending = await db.file_queue
    .where('status')
    .equals('pending')
    .limit(max)
    .toArray();
  const uploadOne = async (e: (typeof pending)[number]): Promise<boolean> => {
    if (e.id === undefined) return false;
    const id = e.kind === 'logo' ? 'shop' : e.target_id;
    let res: Response;
    try {
      res = await fetch(
        `${API_BASE}/files/${e.kind}/${encodeURIComponent(id)}/${e.sha256}`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': e.blob.type || 'image/webp',
            'x-bikri-app': APP_VERSION,
            'x-bikri-schema': String(CLIENT_SCHEMA_VERSION),
            ...(e.staff_id ? { 'x-bikri-staff': e.staff_id } : {}),
          },
          body: e.blob,
          credentials: 'omit',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch (error) {
      throw new OfflineError(error);
    }
    if (res.ok) {
      await db.file_queue.delete(e.id);
      return true;
    }
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    const code = body?.error?.code ?? 'HTTP_ERROR';
    if (
      (res.status >= 500 && code !== 'TENANT_STORAGE_FULL') ||
      res.status === 408 ||
      res.status === 425 ||
      res.status === 429 ||
      code === 'TENANT_READ_ONLY' ||
      code === 'TENANT_QUOTA' ||
      code === 'UNAUTHENTICATED' ||
      code === 'DEVICE_REVOKED' ||
      code === 'TENANT_SUSPENDED' ||
      code === 'SCHEMA_OUTDATED'
    ) {
      const retry = Number(res.headers.get('retry-after'));
      throw new SyncHttpError(
        code,
        res.status,
        body?.error?.message ?? '',
        {},
        Number.isFinite(retry) && retry > 0 ? retry : null,
      );
    }
    await db.file_queue.update(e.id, { status: 'failed' });
    return false;
  };
  // Three concurrent uploads: a 1,000-photo import used to take 100 sync cycles
  // (10 serial files each). The server reserves R2 usage atomically, so parallel
  // uploads cannot overrun the per-shop cap.
  let done = 0;
  for (let at = 0; at < pending.length; at += 3) {
    // Yield between 3-file waves when a local write queues a fresh outbox push so
    // stock movements and deliveries are not starved behind slow media uploads.
    if (at > 0 && shouldYield?.()) break;
    const batch = pending.slice(at, at + 3);
    const results = await Promise.all(batch.map((entry) => uploadOne(entry)));
    done += results.filter(Boolean).length;
  }
  return done;
}

const DOWNLOAD_LIMIT = 6;
const MISS_TTL_MS = 60_000;
const downloads = new Map<string, Promise<Blob | null>>();
const misses = new Map<string, number>();
let activeDownloads = 0;
const downloadWaiters: (() => void)[] = [];

/** A reconnect should retry files that failed while offline; the miss TTL only
 * coalesces repeated misses in one session. */
export function forgetRemoteFileMisses(): void {
  misses.clear();
}

async function acquireDownload(): Promise<void> {
  if (activeDownloads < DOWNLOAD_LIMIT) {
    activeDownloads += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    downloadWaiters.push(() => {
      activeDownloads += 1;
      resolve();
    });
  });
}

function releaseDownload(): void {
  activeDownloads -= 1;
  downloadWaiters.shift()?.();
}

async function downloadRemoteFile(
  db: BikriDb,
  key: string,
): Promise<{ blob: Blob | null; hasToken: boolean }> {
  const token = await deviceToken(db);
  if (!token) return { blob: null, hasToken: false };
  try {
    const res = await fetch(
      `${API_BASE}/files/${key.split('/').map(encodeURIComponent).join('/')}`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          'x-bikri-app': APP_VERSION,
          'x-bikri-schema': String(CLIENT_SCHEMA_VERSION),
        },
        credentials: 'omit',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!res.ok) return { blob: null, hasToken: true };
    const blob = await res.blob();
    // The download succeeded; a Cache Storage failure must not turn it into null.
    await putFile(db.tenantId, key, blob).catch(() => undefined);
    return { blob, hasToken: true };
  } catch {
    return { blob: null, hasToken: true };
  }
}

/** Downloads a file of this shop into the local cache; null when not enrolled, offline or missing. */
export function fetchRemoteFile(
  db: BikriDb,
  key: string,
): Promise<Blob | null> {
  const cacheKey = `${db.tenantId}\u0000${key}`;
  const existing = downloads.get(cacheKey);
  if (existing !== undefined) return existing;
  const missedAt = misses.get(cacheKey);
  if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS)
    return Promise.resolve(null);
  const promise = (async () => {
    await acquireDownload();
    try {
      const { blob, hasToken } = await downloadRemoteFile(db, key);
      // Do not remember "not enrolled" as a 404; the till can enrol seconds later.
      if (blob === null && hasToken) misses.set(cacheKey, Date.now());
      return blob;
    } finally {
      releaseDownload();
      downloads.delete(cacheKey);
    }
  })();
  downloads.set(cacheKey, promise);
  return promise;
}
