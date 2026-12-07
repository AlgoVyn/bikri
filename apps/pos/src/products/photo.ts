import type { Photo } from '../data/photo.ts';
import { type CropArea, clampCropArea } from '../lib/crop.ts';

export type { Photo } from '../data/photo.ts';
export { photoKey } from '../data/photo.ts';

/** Product photo (screens/08): square crop, 512×512 WebP q 0.8, ≤ 150 KB. */
export const PHOTO_SIZE = 512;
export const PHOTO_MAX_BYTES = 150 * 1024;
const QUALITIES = [0.8, 0.7, 0.6, 0.5, 0.4];

export class PhotoError extends Error {
  constructor() {
    super('could not read this image');
    this.name = 'PhotoError';
  }
}

export async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    await blob.arrayBuffer(),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Centre square of a w×h image. */
export function squareCrop(
  width: number,
  height: number,
): { sx: number; sy: number; side: number } {
  const side = Math.min(width, height);
  return {
    sx: Math.round((width - side) / 2),
    sy: Math.round((height - side) / 2),
    side,
  };
}

/**
 * The square part of a picked crop. The dialog keeps a square selection, but a
 * one-pixel rounding difference is centred rather than stretched into 512×512.
 */
export function photoCrop(
  width: number,
  height: number,
  area?: CropArea,
): { sx: number; sy: number; side: number } {
  if (!area) return squareCrop(width, height);
  const crop = clampCropArea(area, width, height);
  if (!crop) return squareCrop(width, height);
  const side = Math.min(crop.width, crop.height);
  return {
    sx: Math.round(crop.x + (crop.width - side) / 2),
    sy: Math.round(crop.y + (crop.height - side) / 2),
    side,
  };
}

/**
 * Encodes at falling quality until ≤ 150 KB. Browsers that cannot encode WebP (older Safari
 * returns PNG) fall back to JPEG (D-092).
 */
export async function encodeUnderLimit(
  encode: (type: string, quality: number) => Promise<Blob | null>,
): Promise<Pick<Photo, 'blob' | 'ext'>> {
  let last: Blob | null = null;
  for (const type of ['image/webp', 'image/jpeg']) {
    for (const q of QUALITIES) {
      const blob = await encode(type, q);
      if (!blob || blob.type !== type) break;
      last = blob;
      if (blob.size <= PHOTO_MAX_BYTES)
        return { blob, ext: type === 'image/webp' ? 'webp' : 'jpg' };
    }
    if (last)
      return { blob: last, ext: last.type === 'image/webp' ? 'webp' : 'jpg' };
  }
  throw new PhotoError();
}

/* v8 ignore start -- canvas and image decoding need a real browser (covered by e2e). */
export async function processPhoto(
  file: Blob,
  area?: CropArea,
): Promise<Photo> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new PhotoError();
  });
  const { sx, sy, side } = photoCrop(bitmap.width, bitmap.height, area);
  const canvas = document.createElement('canvas');
  canvas.width = PHOTO_SIZE;
  canvas.height = PHOTO_SIZE;
  let source: ImageBitmap = bitmap;
  let resized: ImageBitmap | null = null;
  try {
    // Prefer browser sub-rect resize decode so a 12–48 MP camera bitmap can be
    // closed before GPU upload when supported (`H5`).
    try {
      resized = await createImageBitmap(file, sx, sy, side, side, {
        resizeWidth: PHOTO_SIZE,
        resizeHeight: PHOTO_SIZE,
        resizeQuality: 'high',
      });
      bitmap.close();
      source = resized;
    } catch {
      source = bitmap;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new PhotoError();
    ctx.imageSmoothingQuality = 'high';
    if (source === resized) {
      ctx.drawImage(source, 0, 0, PHOTO_SIZE, PHOTO_SIZE);
    } else {
      ctx.drawImage(source, sx, sy, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE);
    }
    const { blob, ext } = await encodeUnderLimit(
      (type, q) => new Promise((resolve) => canvas.toBlob(resolve, type, q)),
    );
    return { blob, ext, sha256: await sha256Hex(blob) };
  } finally {
    bitmap.close();
    resized?.close();
    // Release the full-size backing store; a 12–48 MP camera bitmap otherwise keeps
    // its RGBA buffer alive until GC (M6).
    canvas.width = 0;
    canvas.height = 0;
  }
}
/* v8 ignore stop */
