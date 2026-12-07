import { packMono, prepareLogo } from '@bikri/printer/raster';
import type { LogoData } from '../data/setup.ts';
import { type CropArea, clampCropArea } from './crop.ts';

export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const LOGO_MAX_WIDTH = 576;
/** An extreme aspect ratio must not allocate a megapixel-tall bitmap. */
export const LOGO_MAX_HEIGHT = 288;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/svg+xml']);

export class LogoError extends Error {
  constructor() {
    super('logo must be PNG, JPG or SVG up to 2 MB');
    this.name = 'LogoError';
  }
}

export type LogoArea = CropArea;

export type ProcessedLogo = LogoData & {
  /** 1-bit dithered thermal look at 80 mm (data URL). */
  previewUrl: string;
};

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new LogoError());
    };
    img.src = url;
  });
}

function canvas(
  width: number,
  height: number,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  if (!ctx) throw new LogoError();
  return [c, ctx];
}

async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    await blob.arrayBuffer(),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Clamp a requested crop to the source image; null when it is unusable. */
export function cropArea(
  area: LogoArea | undefined,
  naturalWidth: number,
  naturalHeight: number,
): LogoArea | null {
  return clampCropArea(area, naturalWidth, naturalHeight);
}

export function isValidLogoFile(file: File): boolean {
  return TYPES.has(file.type) && file.size <= LOGO_MAX_BYTES;
}

/** screens/01 step 3: crop, resize to ≤ 576 px wide, PNG for R2, gray bitmap for the printer. */
export async function processLogo(
  file: File,
  area?: LogoArea,
): Promise<ProcessedLogo> {
  if (!isValidLogoFile(file)) throw new LogoError();
  const img = await loadImage(file);
  const natural = img.naturalWidth || LOGO_MAX_WIDTH;
  const naturalHeight = img.naturalHeight || natural;
  const crop = cropArea(area, natural, naturalHeight);
  if (!crop) throw new LogoError();
  let width = Math.min(LOGO_MAX_WIDTH, crop.width);
  let height = Math.max(1, Math.round((crop.height * width) / crop.width));
  if (height > LOGO_MAX_HEIGHT) {
    height = LOGO_MAX_HEIGHT;
    width = Math.max(1, Math.round((crop.width * height) / crop.height));
  }
  const [c, ctx] = canvas(width, height);
  try {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(
      img,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      width,
      height,
    );
    const png = await new Promise<Blob>((resolve, reject) => {
      c.toBlob((b) => (b ? resolve(b) : reject(new LogoError())), 'image/png');
    });
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i += 1) {
      gray[i] = Math.round(
        0.299 * (rgba[i * 4] ?? 255) +
          0.587 * (rgba[i * 4 + 1] ?? 255) +
          0.114 * (rgba[i * 4 + 2] ?? 255),
      );
    }
    const bitmap = { width, height, data: gray, format: 'gray' as const };
    return {
      png,
      sha256: await sha256Hex(png),
      bitmap,
      previewUrl: ditheredPreview(bitmap),
    };
  } finally {
    c.width = 0;
    c.height = 0;
  }
}

/** What the printer will print: prepareLogo at 576 dots, Floyd–Steinberg to 1 bit. */
export function ditheredPreview(bitmap: LogoData['bitmap']): string {
  const fitted = prepareLogo(bitmap, 576);
  const packed = packMono(fitted, 'dither');
  const [c, ctx] = canvas(fitted.width, fitted.height);
  try {
    const image = ctx.createImageData(fitted.width, fitted.height);
    for (let y = 0; y < fitted.height; y += 1) {
      for (let x = 0; x < fitted.width; x += 1) {
        const byte = packed.data[y * packed.widthBytes + (x >> 3)] ?? 0;
        const v = byte & (1 << (7 - (x & 7))) ? 0 : 255;
        const o = (y * fitted.width + x) * 4;
        image.data[o] = v;
        image.data[o + 1] = v;
        image.data[o + 2] = v;
        image.data[o + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    return c.toDataURL('image/png');
  } finally {
    c.width = 0;
    c.height = 0;
  }
}
