/** Paper alignment. ESC/POS `1B 61 n`: 0 left, 1 centre, 2 right. */
export type Align = 'left' | 'center' | 'right';

/**
 * `small` is Font B (`1B 4D 01`, 9×17 dots: 4/3 as many columns), used for the
 * "Powered by AlgoVyn" line (06 §4.4). `double` is width and height (`1D 21 11`).
 * `double-height` is height only (`1D 21 01`) in raw ESC/POS text mode so a
 * full-width total still fits; proportional renderers enlarge it at 1.5× so
 * Inter/Urdu glyphs keep their aspect ratio without dominating the receipt.
 */
export type TextSize = 'small' | 'normal' | 'double' | 'double-height';

/** One column of a laid text line; `end` means right-aligned (value column). */
export type LaidCell = {
  text: string;
  align?: 'start' | 'end';
  /** Grid columns spanned by this cell (2 for a bundle name over item+price). */
  span?: number;
};

export type RasterFormat = 'rgba' | 'gray';

/** Unpacked bitmap. Gray is one byte per pixel; RGBA is four. 0 is black, 255 is white. */
export type RasterSource = {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
  format: RasterFormat;
};

export type RenderLineOptions = {
  /** Paper width in dots (384 for 58 mm, 576 for 80 mm, overridable). */
  dots: number;
  /** Columns this line was laid out for; raster text must match the same grid. */
  charsPerLine?: number;
  /**
   * Printer profile columns before size adjustment (`small` × 4/3, `double` ÷ 2).
   * Used to pick the 1.25× 42+ thermal font independently of the line size.
   * Defaults to inferring the profile width from `charsPerLine` and `size`.
   */
  baseCharsPerLine?: number;
  align: Align;
  bold: boolean;
  size: TextSize;
  /** True when the line contains Arabic-script characters. */
  rtl: boolean;
  /**
   * Explicit columns for pair/item/header rows, always in receipt order
   * (start → end) regardless of the line direction. Renderers apply bidi per
   * cell; HTML already draws these.
   */
  cells?: readonly LaidCell[];
};

/**
 * Browser seam for logo-independent text rasters.
 * The till implements this with OffscreenCanvas (Inter / Noto Naskh Arabic UI).
 * Node tests use {@link createFakeRasterRenderer}. Return gray or RGBA;
 * the encoder thresholds text at 50% luminance. Width should equal `dots`.
 */
export interface RasterRenderer {
  renderLine(text: string, options: RenderLineOptions): RasterSource;
}

/**
 * Ordered receipt blocks. The same list feeds ESC/POS, the text preview,
 * and (later) HTML / PNG. `breakdown` is the 58 mm qty line
 * (`    1 x 42,000 -2,000`); columns mode uses `price` and ignores it. `image`
 * is an explicit bitmap (tests and pre-rendered art).
 */
export type Block =
  | { t: 'logo' }
  | {
      t: 'text';
      text: string;
      align?: Align;
      bold?: boolean;
      size?: TextSize;
      /** Pre-aligned text (column headers); do not apply the non-ASCII 60% wrap. */
      nowrap?: boolean;
      /**
       * Structured columns for HTML/raster renderers (column headers, items and
       * pairs). `text` stays the space-padded ESC/POS source of truth.
       */
      cells?: LaidCell[];
    }
  | {
      t: 'pair';
      left: string;
      right: string;
      bold?: boolean;
      size?: TextSize;
    }
  | {
      t: 'entry';
      left: string;
      right: string;
      bold?: boolean;
      size?: TextSize;
    }
  | {
      t: 'item';
      name: string;
      qty: string;
      /** Columns mode: unit price shown before qty (`42,000`). */
      price?: string;
      amount: string;
      /** Columns mode: name spans the item + price columns (bundle components). */
      spanPrice?: boolean;
      /** Legacy extra line; ignored by the columns layout. */
      detail?: string;
      /** Stacked mode: left side of the qty line, leading space included. */
      breakdown?: string;
      bold?: boolean;
    }
  | { t: 'rule'; char: '-' | '=' }
  | { t: 'qr'; data: string }
  | { t: 'feed'; lines: number }
  | { t: 'cut' }
  | { t: 'drawer' }
  | { t: 'image'; source: RasterSource; dither?: boolean };

export type CutMode = 'partial' | 'full' | 'none';

export type ReceiptLanguage = 'en' | 'roman-ur' | 'ur';
