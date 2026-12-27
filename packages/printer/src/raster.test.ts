import { describe, expect, it } from 'vitest';
import {
  centerOnWidth,
  encodeGsV0,
  logoGsV0,
  packMono,
  prepareLogo,
  prepareLogoColor,
  scaleToFit,
  scaleToFitColor,
  solidRule,
} from './raster.ts';
import type { RasterSource } from './types.ts';

// 06 §10 raster.test.ts: 1-bit packing of a known 16×2 bitmap; band splitting at 255 rows.

function gray(
  width: number,
  height: number,
  pixel: (x: number, y: number) => number,
): RasterSource {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data[y * width + x] = pixel(x, y);
  }
  return { width, height, data, format: 'gray' };
}

describe('solidRule', () => {
  it('fills every row to the print width and pads partial bytes white', () => {
    expect(solidRule(10, '-')).toEqual({
      widthBytes: 2,
      height: 2,
      data: Uint8Array.from([0xff, 0xc0, 0xff, 0xc0]),
    });
    expect(solidRule(8, '=')).toEqual({
      widthBytes: 1,
      height: 4,
      data: Uint8Array.from([0xff, 0xff, 0xff, 0xff]),
    });
  });
});

describe('packMono', () => {
  it('packs a known 16×2 bitmap MSB-first, 1 = black', () => {
    // Row 0: black at x = 0 and 15; row 1: black at x = 0..7.
    const src = gray(16, 2, (x, y) =>
      (y === 0 && (x === 0 || x === 15)) || (y === 1 && x < 8) ? 0 : 255,
    );
    const packed = packMono(src, 'threshold');
    expect(packed.widthBytes).toBe(2);
    expect([...packed.data]).toEqual([0x80, 0x01, 0xff, 0x00]);
  });

  it('thresholds at 50% luminance and pads the last byte with white', () => {
    const src = gray(10, 1, (x) => (x < 5 ? 127 : 128));
    expect([...packMono(src, 'threshold').data]).toEqual([0xf8, 0x00]);
  });

  it('reads RGBA with alpha over white', () => {
    const data = Uint8Array.from([
      0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 255,
    ]);
    const packed = packMono(
      { width: 4, height: 1, data, format: 'rgba' },
      'threshold',
    );
    expect([...packed.data]).toEqual([0x90]);

    // Coloured pixel 0 bails out of packOpaqueGrayRgba before allocation.
    const coloured = packMono(
      {
        width: 2,
        height: 1,
        data: Uint8Array.from([200, 10, 10, 255, 255, 255, 255, 255]),
        format: 'rgba',
      },
      'threshold',
    );
    expect([...coloured.data]).toEqual([0x80]);
  });

  it('packs opaque grayscale RGBA exactly like blended luma', () => {
    // The Urdu canvas renderer returns opaque black/white/grey, the fast path.
    const width = 13;
    const height = 3;
    const rgba = new Uint8Array(width * height * 4);
    const graySource = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i += 1) {
      const black = (i * 7 + Math.floor(i / width)) % 3 === 0;
      const value = black ? 0 : 255;
      graySource[i] = value;
      rgba[i * 4] = value;
      rgba[i * 4 + 1] = value;
      rgba[i * 4 + 2] = value;
      rgba[i * 4 + 3] = 255;
    }
    const fromRgba = packMono(
      { width, height, data: rgba, format: 'rgba' },
      'threshold',
    );
    const fromGray = packMono(
      { width, height, data: graySource, format: 'gray' },
      'threshold',
    );
    expect([...fromRgba.data]).toEqual([...fromGray.data]);
    expect(fromRgba.widthBytes).toBe(2);

    // Mid-greys (antialiased glyph edges) use exact integer weighting so 128
    // stays white on both the opaque-grey fast path and the general RGBA path.
    const shades = new Uint8Array([0, 64, 127, 128, 200, 255]);
    const shadeRgba = new Uint8Array(shades.length * 4);
    for (let i = 0; i < shades.length; i += 1) {
      const value = shades[i] ?? 0;
      shadeRgba.set([value, value, value, 255], i * 4);
    }
    const packed = packMono(
      { width: shades.length, height: 1, data: shadeRgba, format: 'rgba' },
      'threshold',
    );
    const expected = shades.map((value) =>
      (299 * value + 587 * value + 114 * value) / 1000 < 128 ? 1 : 0,
    );
    const bits: number[] = [];
    for (let x = 0; x < shades.length; x += 1) {
      bits.push(((packed.data[0] ?? 0) >> (7 - x)) & 1);
    }
    expect(bits).toEqual([...expected]);

    // 127 is black and 128 is white in the opaque-grey fast path, direct gray
    // threshold, and general blendedLuma fallback (triggered by a colour pixel).
    const boundary = packMono(
      {
        width: 2,
        height: 1,
        data: Uint8Array.from([127, 127, 127, 255, 128, 128, 128, 255]),
        format: 'rgba',
      },
      'threshold',
    );
    expect([...boundary.data]).toEqual([0x80]);
    const boundaryFallback = packMono(
      {
        width: 3,
        height: 1,
        data: Uint8Array.from([
          127, 127, 127, 255, 128, 128, 128, 255, 255, 0, 0, 255,
        ]),
        format: 'rgba',
      },
      'threshold',
    );
    expect(((boundaryFallback.data[0] ?? 0) >> 7) & 1).toBe(1);
    expect(((boundaryFallback.data[0] ?? 0) >> 6) & 1).toBe(0);
    const boundaryGray = packMono(
      gray(2, 1, (x) => (x === 0 ? 127 : 128)),
      'threshold',
    );
    expect([...boundaryGray.data]).toEqual([0x80]);
  });

  it('packs opaque black/white Gray directly and falls back for other greys', () => {
    const mono = gray(10, 1, (x) => (x % 2 === 0 ? 0 : 255));
    expect([...packMono(mono, 'threshold').data]).toEqual([0xaa, 0x80]);
    // 127 is black at the 50% threshold even though it is not pure white.
    const grey = gray(10, 1, (x) => (x < 5 ? 127 : 128));
    expect([...packMono(grey, 'threshold').data]).toEqual([0xf8, 0x00]);
  });

  it('dithers a 50% grey to about half black (Floyd–Steinberg)', () => {
    const src = gray(64, 64, () => 128);
    const packed = packMono(src, 'dither');
    let black = 0;
    for (const byte of packed.data)
      for (let b = 0; b < 8; b += 1) black += (byte >> b) & 1;
    expect(black / (64 * 64)).toBeGreaterThan(0.4);
    expect(black / (64 * 64)).toBeLessThan(0.6);
  });
});

describe('encodeGsV0', () => {
  it('writes the header with width in bytes and height in rows', () => {
    const bytes = encodeGsV0({
      widthBytes: 2,
      height: 1,
      data: Uint8Array.from([0xaa, 0x55]),
    });
    expect([...bytes]).toEqual([
      0x1d, 0x76, 0x30, 0x00, 2, 0, 1, 0, 0xaa, 0x55,
    ]);
  });

  it('splits into bands of at most 255 rows', () => {
    const height = 600;
    const bytes = encodeGsV0({
      widthBytes: 1,
      height,
      data: new Uint8Array(height),
    });
    const headers: number[] = [];
    let i = 0;
    while (i < bytes.length) {
      expect([...bytes.subarray(i, i + 4)]).toEqual([0x1d, 0x76, 0x30, 0x00]);
      const rows = (bytes[i + 6] ?? 0) + 256 * (bytes[i + 7] ?? 0);
      headers.push(rows);
      i += 8 + rows;
    }
    expect(headers).toEqual([255, 255, 90]);
  });

  it('rejects short data', () => {
    expect(() =>
      encodeGsV0({ widthBytes: 2, height: 2, data: new Uint8Array(3) }),
    ).toThrow();
  });
});

describe('logo preparation (06 §6)', () => {
  it('scales to at most 40% of dots and 80 px tall, centred on the paper width', () => {
    const logo = prepareLogo(
      gray(1000, 1000, () => 0),
      576,
    );
    expect(logo.width).toBe(576);
    expect(logo.height).toBe(80);
    const wide = prepareLogo(
      gray(2000, 100, () => 0),
      384,
    );
    expect(wide.width).toBe(384);
    // 40% of 384 = 153 px of logo → about 115 white columns each side.
    const row = [...wide.data.subarray(0, 384)];
    const firstBlack = row.indexOf(0);
    const lastBlack = row.lastIndexOf(0);
    expect(lastBlack - firstBlack + 1).toBeLessThanOrEqual(153);
    expect(Math.abs(firstBlack - (383 - lastBlack))).toBeLessThanOrEqual(1);
  });

  it('never upscales', () => {
    const small = scaleToFit(
      gray(10, 5, () => 0),
      300,
      160,
    );
    expect([small.width, small.height]).toEqual([10, 5]);
  });

  it('downscales RGBA inputs using weighted luma without upscaling', () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i += 1) {
      rgba.set([0, 0, 0, 255], i * 4);
    }
    const scaled = scaleToFit(
      { width: 4, height: 4, data: rgba, format: 'rgba' },
      2,
      2,
    );
    expect(scaled.format).toBe('gray');
    expect([scaled.width, scaled.height]).toEqual([2, 2]);
    expect([...scaled.data]).toEqual([0, 0, 0, 0]);
  });

  it('preserves RGBA colour when scaling and centering logos for previews/A4', () => {
    const source: RasterSource = {
      width: 2,
      height: 1,
      data: Uint8ClampedArray.from([255, 0, 0, 255, 0, 0, 255, 255]),
      format: 'rgba',
    };
    expect(scaleToFitColor(source, 10, 10)).toBe(source);
    const logo = prepareLogoColor(source, 8);
    expect(logo).toMatchObject({ width: 8, height: 1, format: 'rgba' });
    const white = [255, 255, 255, 255];
    expect([...logo.data]).toEqual([
      ...white,
      ...white,
      ...white,
      255,
      0,
      0,
      255,
      0,
      0,
      255,
      255,
      ...white,
      ...white,
      ...white,
    ]);
    expect(
      scaleToFitColor(
        gray(4, 2, () => 0),
        2,
        2,
      ).format,
    ).toBe('gray');
  });

  it('downscales RGBA by averaging channels and validates colour targets', () => {
    const data = new Uint8Array(4 * 2 * 4);
    for (let y = 0; y < 2; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        const offset = (y * 4 + x) * 4;
        if (x < 2) data.set([255, 0, 0, 255], offset);
        else data.set([0, 0, 255, 255], offset);
      }
    }
    const source: RasterSource = { width: 4, height: 2, data, format: 'rgba' };
    const scaled = scaleToFitColor(source, 2, 1);
    expect(scaled).toMatchObject({ width: 2, height: 1, format: 'rgba' });
    expect([...scaled.data]).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
    expect(centerOnWidth(source, 4)).toBe(source);
    expect(() => scaleToFitColor(source, Number.NaN, 10)).toThrow();
    expect(() => scaleToFitColor(source, 2, 0)).toThrow();
    expect(() =>
      scaleToFitColor({ ...source, data: data.subarray(0, 4) }, 2, 2),
    ).toThrow(/RGBA buffer length/);
    expect(() => prepareLogoColor(source, 4)).toThrow(/dots/);
  });

  it('rejects a NaN target and a truncated same-size gray buffer', () => {
    expect(() =>
      scaleToFit(
        gray(4, 4, () => 0),
        Number.NaN,
        10,
      ),
    ).toThrow();
    expect(() =>
      scaleToFit(
        gray(4, 4, () => 0),
        Number.POSITIVE_INFINITY,
        10,
      ),
    ).toThrow();
    // The same-size fast path used to return the short buffer as-is.
    expect(() =>
      scaleToFit(
        { width: 4, height: 4, data: new Uint8Array(4), format: 'gray' },
        10,
        10,
      ),
    ).toThrow();
  });
});

describe('logo GS v 0 cache (M17.2)', () => {
  const logo = (offset: number): RasterSource => {
    const width = 40;
    const height = 12;
    const data = new Uint8Array(width * height);
    for (let i = 0; i < data.length; i += 1) {
      data[i] = (i + offset) % 3 === 0 ? 0 : 255;
    }
    return { width, height, data, format: 'gray' };
  };

  it('returns the exact bytes of the uncached encoder', () => {
    const source = logo(0);
    const expected = encodeGsV0(packMono(prepareLogo(source, 384), 'dither'));
    expect([...logoGsV0(source, 384)]).toEqual([...expected]);
  });

  it('reuses the packed bytes for the same pixels from a fresh buffer and dots', () => {
    const first = logoGsV0(logo(0), 384);
    // IndexedDB returns a fresh Uint8Array on every kv read; the pixel hash,
    // not object identity, must find the cached bytes.
    const second = logoGsV0(logo(0), 384);
    expect(second).toBe(first);
    const otherDots = logoGsV0(logo(0), 576);
    expect(otherDots).not.toBe(first);
  });

  it('does not reuse bytes for different pixels and bounds the cache', () => {
    const a = logoGsV0(logo(0), 384);
    const b = logoGsV0(logo(1), 384);
    expect([...b]).not.toEqual([...a]);
    // More distinct logos than the cache holds must not grow it without bound;
    // the oldest entries are simply re-encoded.
    for (let i = 2; i < 20; i += 1) {
      logoGsV0(logo(i), 384);
    }
    expect([...logoGsV0(logo(0), 384)]).toEqual([...a]);
  });

  it('rejects a target narrower than 8 dots', () => {
    expect(() => logoGsV0(logo(0), 7)).toThrow();
  });
});
