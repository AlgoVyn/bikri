import type { RasterSource } from './types.ts';

/** 1-bit rows, MSB first, 1 = black. `widthBytes` is `ceil(width / 8)`. */
export type PackedBitmap = {
  widthBytes: number;
  height: number;
  data: Uint8Array;
};

/**
 * Solid full-width horizontal rule for ESC/POS raster printing. `-` is two dots
 * thick and `=` four dots thick; every row spans the whole print width so the
 * line never looks dotted like repeated ASCII hyphens.
 */
export function solidRule(dots: number, char: '-' | '='): PackedBitmap {
  assertSize(dots, 1);
  const height = char === '=' ? 4 : 2;
  const widthBytes = Math.ceil(dots / 8);
  const data = new Uint8Array(widthBytes * height);
  const fullBytes = Math.floor(dots / 8);
  const remainder = dots % 8;
  for (let row = 0; row < height; row += 1) {
    const start = row * widthBytes;
    data.fill(0xff, start, start + fullBytes);
    if (remainder > 0) {
      data[start + fullBytes] = (0xff << (8 - remainder)) & 0xff;
    }
  }
  return { widthBytes, height, data };
}

const BLACK_BELOW = 128;

/** Pixel storage accepted by `RasterSource`; both expose the same indexing. */
type RasterBytes = Uint8Array | Uint8ClampedArray;

function assertSize(width: number, height: number): void {
  if (!Number.isInteger(width) || width < 1) {
    throw new Error('raster width must be a positive integer');
  }
  if (!Number.isInteger(height) || height < 1) {
    throw new Error('raster height must be a positive integer');
  }
}

/** Blend over white, then return 0–255 luminance. */
function blendedLuma(r: number, g: number, b: number, a: number): number {
  const y = (299 * r + 587 * g + 114 * b) / 1000;
  if (a >= 255) {
    return y;
  }
  if (a <= 0) {
    return 255;
  }
  return (y * a + 255 * (255 - a)) / 255;
}

function toLuma(source: RasterSource): Float32Array {
  assertSize(source.width, source.height);
  const count = source.width * source.height;
  const out = new Float32Array(count);
  const format = source.format as string;
  if (format === 'gray') {
    if (source.data.length !== count) {
      throw new Error('gray buffer length does not match width*height');
    }
    for (let i = 0; i < count; i += 1) {
      out[i] = source.data[i] ?? 255;
    }
    return out;
  }
  if (format !== 'rgba') {
    throw new Error('unsupported raster format');
  }
  if (source.data.length !== count * 4) {
    throw new Error('RGBA buffer length does not match width*height*4');
  }
  for (let i = 0; i < count; i += 1) {
    const offset = i * 4;
    out[i] = blendedLuma(
      source.data[offset] ?? 0,
      source.data[offset + 1] ?? 0,
      source.data[offset + 2] ?? 0,
      source.data[offset + 3] ?? 255,
    );
  }
  return out;
}

/**
 * Floyd–Steinberg. 1 = black. Errors use exact sixteenths.
 *
 * The luma buffer is a private copy owned by the caller, so it is diffused in
 * place. The 1-bit output is packed as each pixel is decided: allocating a
 * second `Float32Array`, a `Uint8Array` of bits and then another packed buffer
 * was three full-image copies per logo (M17.2).
 */
function ditherPacked(
  luma: Float32Array,
  width: number,
  height: number,
): PackedBitmap {
  const widthBytes = Math.ceil(width / 8);
  const data = new Uint8Array(widthBytes * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const old = luma[index] ?? 0;
      const black = old < BLACK_BELOW;
      if (black) {
        const byteIndex = y * widthBytes + (x >> 3);
        data[byteIndex] = (data[byteIndex] ?? 0) | (1 << (7 - (x & 7)));
      }
      const err = old - (black ? 0 : 255);
      // Inline the four bounds checks; `spread()` was four calls per pixel.
      if (x + 1 < width) {
        const right = index + 1;
        luma[right] = (luma[right] ?? 0) + err * (7 / 16);
      }
      if (y + 1 < height) {
        const below = (y + 1) * width;
        if (x > 0) {
          const left = below + x - 1;
          luma[left] = (luma[left] ?? 0) + err * (3 / 16);
        }
        const down = below + x;
        luma[down] = (luma[down] ?? 0) + err * (5 / 16);
        if (x + 1 < width) {
          const right = below + x + 1;
          luma[right] = (luma[right] ?? 0) + err * (1 / 16);
        }
      }
    }
  }
  return { widthBytes, height, data };
}

/**
 * Single-pass RGBA threshold packer. Opaque white pixels dominate a text raster
 * (antialiasing background), so a 32-bit view skips them in one comparison.
 * Coloured subpixel-AA edges (ClearType / CoreGraphics) and alpha are handled by
 * exact integer luminance instead of bailing out to a second scan.
 */
function thresholdPackedRgba(
  pixels: RasterBytes,
  width: number,
  height: number,
  widthBytes: number,
): Uint8Array {
  const data = new Uint8Array(widthBytes * height);
  const pixelsCount = width * height;
  const view =
    (pixels.byteOffset & 3) === 0 && (pixels.byteLength & 3) === 0
      ? new Uint32Array(pixels.buffer, pixels.byteOffset, pixelsCount)
      : null;
  for (let y = 0; y < height; y += 1) {
    const byteRow = y * widthBytes;
    const pixelRow = y * width;
    for (let x = 0; x < width; x += 1) {
      const index = pixelRow + x;
      if (view !== null && view[index] === 0xffffffff) continue;
      const offset = index * 4;
      const a = pixels[offset + 3] ?? 255;
      if (a === 0) continue;
      const r = pixels[offset] ?? 0;
      const g = pixels[offset + 1] ?? 0;
      const b = pixels[offset + 2] ?? 0;
      const weighted = 299 * r + 587 * g + 114 * b;
      const black =
        a === 255
          ? weighted < BLACK_BELOW * 1000
          : weighted * a + 255000 * (255 - a) < BLACK_BELOW * 255 * 1000;
      if (black) {
        data[byteRow + (x >> 3)] =
          (data[byteRow + (x >> 3)] ?? 0) | (1 << (7 - (x & 7)));
      }
    }
  }
  return data;
}

/** Grayscale black-or-white fast path; null means a pixel needs the threshold. */
function packOpaqueMonoGray(
  pixels: RasterBytes,
  width: number,
  height: number,
  widthBytes: number,
): Uint8Array | null {
  const v0 = pixels[0] ?? 255;
  if (v0 !== 0 && v0 !== 255) return null;
  const data = new Uint8Array(widthBytes * height);
  let index = 0;
  for (let y = 0; y < height; y += 1) {
    let byteIndex = y * widthBytes;
    for (let x = 0; x < width; x += 1) {
      const value = pixels[index] ?? 255;
      if (value !== 0 && value !== 255) return null;
      if (value === 0) {
        data[byteIndex] = (data[byteIndex] ?? 0) | (1 << (7 - (x & 7)));
      }
      if ((x & 7) === 7) byteIndex += 1;
      index += 1;
    }
  }
  return data;
}

/** 1-bit threshold straight from the source pixels; no full-image luma buffer. */
function thresholdPacked(source: RasterSource): PackedBitmap {
  assertSize(source.width, source.height);
  const { width, height } = source;
  const widthBytes = Math.ceil(width / 8);
  const format = source.format as string;
  if (format === 'gray') {
    if (source.data.length !== width * height)
      throw new Error('gray buffer length does not match width*height');
    const mono = packOpaqueMonoGray(source.data, width, height, widthBytes);
    if (mono !== null) return { widthBytes, height, data: mono };
    const data = new Uint8Array(widthBytes * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if ((source.data[y * width + x] ?? 255) >= BLACK_BELOW) continue;
        const byteIndex = y * widthBytes + (x >> 3);
        data[byteIndex] = (data[byteIndex] ?? 0) | (1 << (7 - (x & 7)));
      }
    }
    return { widthBytes, height, data };
  }
  if (format !== 'rgba') throw new Error('unsupported raster format');
  if (source.data.length !== width * height * 4)
    throw new Error('RGBA buffer length does not match width*height*4');
  return {
    widthBytes,
    height,
    data: thresholdPackedRgba(source.data, width, height, widthBytes),
  };
}

/** Threshold (text) or Floyd–Steinberg (logos). Pads the last byte with white bits. */
export function packMono(
  source: RasterSource,
  mode: 'threshold' | 'dither',
): PackedBitmap {
  if (mode === 'threshold') return thresholdPacked(source);
  const luma = toLuma(source);
  return ditherPacked(luma, source.width, source.height);
}

/**
 * `GS v 0`: `1D 76 30 00 xL xH yL yH data`.
 * Width is in bytes. Bands are at most 255 rows.
 */
export function encodeGsV0(packed: PackedBitmap): Uint8Array {
  if (
    !Number.isInteger(packed.widthBytes) ||
    packed.widthBytes < 1 ||
    packed.widthBytes > 65535
  ) {
    throw new Error('raster width is out of range');
  }
  if (!Number.isInteger(packed.height) || packed.height < 1) {
    throw new Error('raster height is out of range');
  }
  const needed = packed.widthBytes * packed.height;
  if (packed.data.length < needed) {
    throw new Error('raster data is shorter than width*height');
  }
  const bandCount = Math.ceil(packed.height / 255);
  const out = new Uint8Array(needed + bandCount * 8);
  const xL = packed.widthBytes & 0xff;
  const xH = (packed.widthBytes >> 8) & 0xff;
  let row = 0;
  let offset = 0;
  while (row < packed.height) {
    const band = Math.min(255, packed.height - row);
    out[offset] = 0x1d;
    out[offset + 1] = 0x76;
    out[offset + 2] = 0x30;
    out[offset + 3] = 0x00;
    out[offset + 4] = xL;
    out[offset + 5] = xH;
    out[offset + 6] = band & 0xff;
    out[offset + 7] = (band >> 8) & 0xff;
    offset += 8;
    const start = row * packed.widthBytes;
    const len = band * packed.widthBytes;
    out.set(packed.data.subarray(start, start + len), offset);
    offset += len;
    row += band;
  }
  return out;
}

function clampByte(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 255) {
    return 255;
  }
  return Math.round(value);
}

/**
 * Downscale to fit. Never upscales. Result is gray.
 * Targets must be finite; NaN slipped through the `< 1` comparison and produced
 * an empty bitmap. The same-size fast path checks the gray buffer length too,
 * so a truncated logo is rejected instead of printed as garbage.
 */
export function scaleToFit(
  source: RasterSource,
  maxWidth: number,
  maxHeight: number,
): RasterSource {
  const { width, height } = source;
  if (
    !Number.isFinite(maxWidth) ||
    !Number.isFinite(maxHeight) ||
    maxWidth < 1 ||
    maxHeight < 1
  ) {
    throw new Error('scale target must be positive');
  }
  assertSize(width, height);
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  if (targetWidth === width && targetHeight === height) {
    if (source.format === 'gray') {
      if (source.data.length < width * height) {
        throw new Error('gray buffer length does not match width*height');
      }
      return source;
    }
    const luma = toLuma(source);
    const data = new Uint8Array(width * height);
    for (let i = 0; i < data.length; i += 1) {
      data[i] = clampByte(luma[i] ?? 255);
    }
    return { width, height, data, format: 'gray' };
  }
  if (source.format === 'gray' && source.data.length < width * height) {
    throw new Error('gray buffer length does not match width*height');
  }
  const samples: ArrayLike<number> =
    source.format === 'gray' ? source.data : toLuma(source);
  const data = new Uint8Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y += 1) {
    const y0 = (y * height) / targetHeight;
    const y1 = ((y + 1) * height) / targetHeight;
    const yStart = Math.floor(y0);
    const yEnd = Math.min(height, Math.max(yStart + 1, Math.ceil(y1)));
    for (let x = 0; x < targetWidth; x += 1) {
      const x0 = (x * width) / targetWidth;
      const x1 = ((x + 1) * width) / targetWidth;
      const xStart = Math.floor(x0);
      const xEnd = Math.min(width, Math.max(xStart + 1, Math.ceil(x1)));
      let sum = 0;
      let count = 0;
      for (let sy = yStart; sy < yEnd; sy += 1) {
        for (let sx = xStart; sx < xEnd; sx += 1) {
          sum += samples[sy * width + sx] ?? 255;
          count += 1;
        }
      }
      data[y * targetWidth + x] = clampByte(sum / count);
    }
  }
  return { width: targetWidth, height: targetHeight, data, format: 'gray' };
}

/**
 * Downscale to fit while preserving colour. Gray inputs keep the exact gray path;
 * RGBA inputs (shop logos for previews/A4) stay RGBA so colours survive. Never
 * upscales. Thermal ESC/POS packing still converts to luma/dither separately.
 */
export function scaleToFitColor(
  source: RasterSource,
  maxWidth: number,
  maxHeight: number,
): RasterSource {
  if (source.format === 'gray') return scaleToFit(source, maxWidth, maxHeight);
  if (
    !Number.isFinite(maxWidth) ||
    !Number.isFinite(maxHeight) ||
    maxWidth < 1 ||
    maxHeight < 1
  ) {
    throw new Error('scale target must be positive');
  }
  assertSize(source.width, source.height);
  const count = source.width * source.height;
  if (source.data.length !== count * 4) {
    throw new Error('RGBA buffer length does not match width*height*4');
  }
  const scale = Math.min(1, maxWidth / source.width, maxHeight / source.height);
  const targetWidth = Math.max(1, Math.round(source.width * scale));
  const targetHeight = Math.max(1, Math.round(source.height * scale));
  if (targetWidth === source.width && targetHeight === source.height) {
    return source;
  }
  const data = new Uint8Array(targetWidth * targetHeight * 4);
  for (let y = 0; y < targetHeight; y += 1) {
    const y0 = (y * source.height) / targetHeight;
    const y1 = ((y + 1) * source.height) / targetHeight;
    const yStart = Math.floor(y0);
    const yEnd = Math.min(source.height, Math.max(yStart + 1, Math.ceil(y1)));
    for (let x = 0; x < targetWidth; x += 1) {
      const x0 = (x * source.width) / targetWidth;
      const x1 = ((x + 1) * source.width) / targetWidth;
      const xStart = Math.floor(x0);
      const xEnd = Math.min(source.width, Math.max(xStart + 1, Math.ceil(x1)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let total = 0;
      for (let sy = yStart; sy < yEnd; sy += 1) {
        for (let sx = xStart; sx < xEnd; sx += 1) {
          const offset = (sy * source.width + sx) * 4;
          r += source.data[offset] ?? 255;
          g += source.data[offset + 1] ?? 255;
          b += source.data[offset + 2] ?? 255;
          a += source.data[offset + 3] ?? 255;
          total += 1;
        }
      }
      const out = (y * targetWidth + x) * 4;
      data[out] = clampByte(r / total);
      data[out + 1] = clampByte(g / total);
      data[out + 2] = clampByte(b / total);
      data[out + 3] = clampByte(a / total);
    }
  }
  return { width: targetWidth, height: targetHeight, data, format: 'rgba' };
}

/** Place `source` on a white canvas `dots` wide. Extra space is split to the left. */
export function centerOnWidth(
  source: RasterSource,
  dots: number,
): RasterSource {
  if (!Number.isInteger(dots) || dots < 1) {
    throw new Error('dots must be a positive integer');
  }
  const scaled =
    source.format === 'rgba'
      ? scaleToFitColor(source, source.width, source.height)
      : scaleToFit(source, source.width, source.height);
  if (scaled.width > dots) {
    throw new Error('image is wider than the paper');
  }
  if (scaled.width === dots) {
    return scaled;
  }
  const x0 = Math.floor((dots - scaled.width) / 2);
  if (scaled.format === 'rgba') {
    const data = new Uint8Array(dots * scaled.height * 4);
    data.fill(255);
    const rowBytes = scaled.width * 4;
    for (let y = 0; y < scaled.height; y += 1) {
      const row = scaled.data.subarray(y * rowBytes, (y + 1) * rowBytes);
      data.set(row, (y * dots + x0) * 4);
    }
    return { width: dots, height: scaled.height, data, format: 'rgba' };
  }
  const data = new Uint8Array(dots * scaled.height);
  data.fill(255);
  for (let y = 0; y < scaled.height; y += 1) {
    const row = scaled.data.subarray(y * scaled.width, (y + 1) * scaled.width);
    data.set(row, y * dots + x0);
  }
  return { width: dots, height: scaled.height, data, format: 'gray' };
}

/**
 * Logo for the printer: at most 40% of `dots` wide and 80 px tall, centered
 * on the paper. Caller dithers the result.
 */
export function prepareLogo(source: RasterSource, dots: number): RasterSource {
  if (!Number.isInteger(dots) || dots < 8) {
    throw new Error('dots must be an integer >= 8');
  }
  const maxWidth = Math.max(1, Math.min(dots, Math.floor(dots * 0.4)));
  const scaled = scaleToFit(source, maxWidth, 80);
  return centerOnWidth(scaled, dots);
}

/**
 * Same geometry as `prepareLogo`, but keeps RGBA colour for screen previews,
 * shared images and A4 documents. The thermal ESC/POS packer dithers it later.
 */
export function prepareLogoColor(
  source: RasterSource,
  dots: number,
): RasterSource {
  if (!Number.isInteger(dots) || dots < 8) {
    throw new Error('dots must be an integer >= 8');
  }
  const maxWidth = Math.max(1, Math.min(dots, Math.floor(dots * 0.4)));
  const scaled = scaleToFitColor(source, maxWidth, 80);
  return centerOnWidth(scaled, dots);
}

/**
 * Bounded cache of packed `GS v 0` logo bytes. A logo is re-scaled and
 * re-dithered on every receipt, yet the shop logo and the paper width rarely
 * change, so the finished bytes are reused (M17.2). The key includes the pixel
 * hash, dimensions, format and target width; a caller must not mutate a logo's
 * data buffer after printing it (the device logo comes from IndexedDB, which
 * returns a fresh buffer per read).
 */
const LOGO_CACHE_MAX = 8;
const logoCache = new Map<string, Uint8Array>();
/** Same object identity (e.g. the cached shop logo) skips re-hashing its pixels. */
const logoCacheBySource = new WeakMap<RasterSource, Map<string, Uint8Array>>();

function hashRasterData(data: RasterBytes): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < data.length; i += 1) {
    const value = data[i] ?? 0;
    h1 = Math.imul(h1 ^ value, 0x01000193);
    h2 = Math.imul(h2 ^ (value + 0x9e), 0x85ebca6b) ^ (h2 >>> 13);
  }
  return `${h1 >>> 0}:${h2 >>> 0}`;
}

/** Packed and encoded logo for `dots`, cached by logo pixels and target width. */
export function logoGsV0(source: RasterSource, dots: number): Uint8Array {
  if (!Number.isInteger(dots) || dots < 8) {
    throw new Error('dots must be an integer >= 8');
  }
  const shapeKey = `${dots}:${source.format}:${source.width}:${source.height}:${source.data.length}`;
  let bySource = logoCacheBySource.get(source);
  if (bySource !== undefined) {
    const hit = bySource.get(shapeKey);
    if (hit !== undefined) return hit;
  }
  const key = [
    dots,
    source.format,
    source.width,
    source.height,
    source.data.length,
    hashRasterData(source.data),
  ].join(':');
  const cached = logoCache.get(key);
  if (cached !== undefined) {
    if (bySource === undefined) {
      bySource = new Map();
      logoCacheBySource.set(source, bySource);
    }
    bySource.set(shapeKey, cached);
    return cached;
  }
  const bytes = encodeGsV0(packMono(prepareLogo(source, dots), 'dither'));
  if (logoCache.size >= LOGO_CACHE_MAX) {
    const oldest = logoCache.keys().next().value;
    if (oldest !== undefined) {
      logoCache.delete(oldest);
    }
  }
  logoCache.set(key, bytes);
  if (bySource === undefined) {
    bySource = new Map();
    logoCacheBySource.set(source, bySource);
  }
  bySource.set(shapeKey, bytes);
  return bytes;
}

/** Left-align a narrower text bitmap on a white `dots`-wide canvas. */
export function fitRasterToDots(
  source: RasterSource,
  dots: number,
): RasterSource {
  if (!Number.isInteger(dots) || dots < 1) {
    throw new Error('dots must be a positive integer');
  }
  if (source.width === dots) {
    return source;
  }
  if (source.width > dots) {
    throw new Error('rendered line is wider than the paper');
  }
  const gray = scaleToFit(source, source.width, source.height);
  const data = new Uint8Array(dots * gray.height);
  data.fill(255);
  for (let y = 0; y < gray.height; y += 1) {
    const row = gray.data.subarray(y * gray.width, (y + 1) * gray.width);
    data.set(row, y * dots);
  }
  return { width: dots, height: gray.height, data, format: 'gray' };
}
