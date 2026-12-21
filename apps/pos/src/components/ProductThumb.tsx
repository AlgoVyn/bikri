import { useEffect, useRef, useState } from 'react';
import { getDb } from '../data/db.ts';
import {
  fileUrlFor,
  getFile,
  releaseFileUrl,
  retainFileUrl,
  subscribeFileReadyKey,
} from '../data/fileCache.ts';
import { TILE_BG, tileBg } from '../lib/tiles.ts';
import { fetchRemoteFile, forgetRemoteFileMisses } from '../sync/files.ts';

const ONLINE_RETRY = new Set<() => void>();
let onlineListenerInstalled = false;

function handleSharedOnline(): void {
  forgetRemoteFileMisses();
  for (const retry of ONLINE_RETRY) retry();
}

function subscribeOnlineRetry(fn: () => void): () => void {
  ONLINE_RETRY.add(fn);
  if (!onlineListenerInstalled && typeof window !== 'undefined') {
    onlineListenerInstalled = true;
    window.addEventListener('online', handleSharedOnline);
  }
  return () => {
    ONLINE_RETRY.delete(fn);
    if (
      ONLINE_RETRY.size === 0 &&
      onlineListenerInstalled &&
      typeof window !== 'undefined'
    ) {
      onlineListenerInstalled = false;
      window.removeEventListener('online', handleSharedOnline);
    }
  };
}

const SIZES = {
  sm: { box: 'size-8 rounded-control', text: '', px: 32 },
  row: { box: 'size-10 rounded-control', text: '', px: 40 },
  header: { box: 'size-10 rounded-control', text: '', px: 40 },
  tile: { box: 'size-10 rounded-control', text: 'text-small', px: 40 },
  md: { box: 'size-16 rounded-card', text: 'text-h2', px: 64 },
  lg: { box: 'size-20 rounded-card', text: 'text-h1', px: 80 },
  xl: { box: 'size-24 rounded-card', text: 'text-h1', px: 96 },
} as const;

export type ProductThumbSize = keyof typeof SIZES;

/**
 * Object URL of a cached photo for the active shop, or null (works offline, 01 §PWA).
 * `putFile` fires an event after a photo is cached, so a preview that mounted before an
 * upload or pull finished retries instead of staying blank until it remounts.
 */
export function useFileUrl(key: string | null | undefined): string | null {
  const [result, setResult] = useState<{
    key: string;
    url: string | null;
  } | null>(null);
  const hasUrl = useRef(false);
  useEffect(() => {
    hasUrl.current =
      result !== null && result.key === key && result.url !== null;
  }, [result, key]);
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const db = getDb();
    retainFileUrl(db.tenantId, key);
    const run = () => {
      if (hasUrl.current) return;
      void fileUrlFor(db.tenantId, key, () =>
        getFile(db.tenantId, key).then(
          (hit) => hit ?? fetchRemoteFile(db, key),
        ),
      )
        .then((url) => {
          if (!alive) return;
          setResult((previous) =>
            previous?.key === key && previous.url === url
              ? previous
              : { key, url },
          );
          if (url !== null) return;
          // A file can be cached while the miss is in flight (upload or a second
          // preview's download); re-check once instead of waiting for another event.
          void getFile(db.tenantId, key)
            .then((hit) => {
              if (alive && hit) run();
            })
            .catch(() => undefined);
        })
        .catch(() => {
          if (alive) setResult({ key, url: null });
        });
    };
    const unsubscribeReady = subscribeFileReadyKey(db.tenantId, key, run);
    const unsubscribeOnline = subscribeOnlineRetry(run);
    run();
    return () => {
      alive = false;
      releaseFileUrl(db.tenantId, key);
      unsubscribeReady();
      unsubscribeOnline();
    };
  }, [key]);
  return result !== null && result.key === key ? result.url : null;
}

function Monogram({
  name,
  color,
  className,
}: {
  name: string;
  color: unknown;
  className: string;
}) {
  const clean = name.trim();
  const words = clean.split(/\s+/).filter(Boolean);
  const monogram =
    (words.length > 1
      ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}`
      : clean.slice(0, 2)) || '?';
  const palette = typeof color === 'string' && color in TILE_BG ? color : null;
  const rings = [
    'ring-t1/40',
    'ring-t2/40',
    'ring-t3/40',
    'ring-t4/40',
    'ring-t5/40',
    'ring-t6/40',
    'ring-t7/40',
    'ring-t8/40',
  ] as const;
  let hash = 0;
  for (const char of clean) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const ring = rings[hash % rings.length] ?? rings[0];
  return (
    <span
      aria-hidden="true"
      className={`flex items-center justify-center font-semibold ${className} ${
        palette
          ? `text-tile-ink ${tileBg(palette)}`
          : `bg-surface-2 text-text-muted ring-1 ring-inset ${ring}`
      }`}
    >
      {monogram.toUpperCase()}
    </span>
  );
}

/** Product photo, or a coloured tile with a two-letter monogram (category colour). */
export function ProductThumb({
  name,
  imageKey,
  color,
  size = 'sm',
  fallback = 'monogram',
}: {
  name: string;
  imageKey: unknown;
  color: unknown;
  size?: ProductThumbSize;
  /** `none` reserves nothing when there is no photo (dense cart rows). */
  fallback?: 'monogram' | 'none';
}) {
  const key = typeof imageKey === 'string' ? imageKey : null;
  const url = useFileUrl(key);
  // Track the URL that loaded/failed instead of resetting in an effect: a cached image
  // can fire `onLoad` before an effect would run and stay invisible.
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const loaded = url !== null && loadedUrl === url;
  const failed = url !== null && failedUrl === url;
  const { box, text, px } = SIZES[size];
  if (!url || failed)
    return fallback === 'none' ? null : (
      <Monogram
        name={name}
        color={color}
        className={`shrink-0 ${box} ${text}`}
      />
    );
  return (
    <span
      className={`relative block shrink-0 overflow-hidden ring-1 ring-divider ring-inset ${box}`}
    >
      <Monogram
        name={name}
        color={color}
        className={`pointer-events-none absolute inset-0 transition-opacity duration-150 ${text} ${
          loaded ? 'opacity-0' : 'opacity-100'
        }`}
      />
      <img
        src={url}
        alt=""
        data-testid="product-photo"
        width={px}
        height={px}
        loading="lazy"
        decoding="async"
        draggable={false}
        onLoad={() => setLoadedUrl(url)}
        onError={() => setFailedUrl(url)}
        className={`absolute inset-0 size-full object-cover transition-opacity duration-150 ${
          loaded ? 'opacity-100' : 'opacity-0'
        }`}
      />
    </span>
  );
}
