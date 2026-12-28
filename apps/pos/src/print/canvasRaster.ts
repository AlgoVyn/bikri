/** Browser text rasteriser for thermal receipt lines (06 §6). */
import {
  isolateLtrRuns,
  PROPORTIONAL_DOUBLE_HEIGHT_SCALE,
  type RasterRenderer,
  type RasterSource,
  RECEIPT_LINE_HEIGHT,
  RECEIPT_RTL_LINE_HEIGHT,
  type RenderLineOptions,
  receiptFontWidthFactor,
} from '@bikri/printer';
import { cellBoxes } from './cellLayout.ts';

const rasterFontCache = new WeakMap<Document, Map<boolean, Promise<void>>>();

/** Canvas silently falls back if the font is not loaded; the thermal path must await these. */
export function prepareRasterFonts(
  doc: Document = document,
  needUrdu = true,
): Promise<void> {
  let byUrdu = rasterFontCache.get(doc);
  if (byUrdu === undefined) {
    byUrdu = new Map();
    rasterFontCache.set(doc, byUrdu);
  }
  const cached = byUrdu.get(needUrdu);
  if (cached !== undefined) return cached;
  const fonts = doc.fonts;
  if (!fonts) {
    const done = Promise.resolve();
    byUrdu.set(needUrdu, done);
    return done;
  }
  // Inter is the receipt's Latin face (receiptImage.ts / HTML print / preview);
  // Noto Naskh is the Urdu face, loaded only when the receipt actually has Urdu.
  // Both woff2 files ship with the app.
  const requests = needUrdu
    ? [
        fonts.load('400 24px "Noto Naskh Arabic UI"', 'ب'),
        fonts.load('700 24px "Noto Naskh Arabic UI"', 'ب'),
        fonts.load('400 24px Inter'),
        fonts.load('700 24px Inter'),
      ]
    : [fonts.load('400 24px Inter'), fonts.load('700 24px Inter')];
  const done: Promise<void> = Promise.allSettled(requests).then((results) => {
    // An offline/failed font load must not be cached forever; evict so a later
    // print after the font is available retries the load.
    if (results.some((result) => result.status === 'rejected')) {
      if (byUrdu.get(needUrdu) === done) byUrdu.delete(needUrdu);
    }
  });
  byUrdu.set(needUrdu, done);
  return done;
}

export function createCanvasRasterRenderer(
  doc: Document = document,
): RasterRenderer {
  // One backing bitmap per line size. Resizing a canvas drops and reallocates its
  // bitmap, which used to happen for every one of the 40–60 receipt lines.
  const surfaces = new Map<
    string,
    { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D }
  >();
  return {
    renderLine(text: string, o: RenderLineOptions): RasterSource {
      // Size lines from the column count so 32/48-column text lands on the same
      // grid as the ESC/POS text path; `maxWidth` alone would condense a fixed
      // 24px line instead.
      const columns =
        o.charsPerLine ?? Math.max(1, Math.round(o.dots / (o.rtl ? 20 : 12)));
      // `double` already halves charsPerLine in textColumns; `double-height`
      // keeps the full column grid, so scale its glyphs proportionally here
      // instead of stretching them vertically (which looked condensed).
      const sizeScale =
        o.size === 'double-height' ? PROPORTIONAL_DOUBLE_HEIGHT_SCALE : 1;
      // `charsPerLine` is already size-adjusted (Font B 4/3, double 1/2). Use
      // the printer profile width for the 42+ large-font decision instead.
      const profileColumns =
        o.baseCharsPerLine ??
        (o.size === 'small'
          ? Math.max(1, Math.floor(columns * 0.75))
          : o.size === 'double'
            ? columns * 2
            : columns);
      // Latin and Urdu share receiptImage.ts's proportional body scale
      // (dots / (columns × glyph width factor)), so 44/58/80 mm stay consistent.
      const bodyPx = Math.max(
        8,
        Math.floor(
          (o.dots / (columns * receiptFontWidthFactor(profileColumns))) *
            sizeScale,
        ),
      );
      const latinPx = bodyPx;
      const urduPx = bodyPx;
      const height = Math.ceil(
        (o.rtl ? urduPx : latinPx) *
          (o.rtl ? RECEIPT_RTL_LINE_HEIGHT : RECEIPT_LINE_HEIGHT),
      );
      const key = `${o.dots}x${height}`;
      let surface = surfaces.get(key);
      if (!surface) {
        const canvas = doc.createElement('canvas');
        canvas.width = o.dots;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('canvas unavailable');
        surface = { canvas, ctx };
        surfaces.set(key, surface);
      }
      const { ctx } = surface;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, o.dots, height);
      ctx.fillStyle = '#000';
      ctx.textBaseline = 'middle';
      // Draw explicit pair/item cells at real column boundaries. Space padding in a
      // proportional Urdu font collapses the columns on these rows.
      const drawCell = (
        value: string,
        cellX: number,
        cellAlign: CanvasTextAlign,
        cellRtl: boolean,
        maxWidth: number,
      ): void => {
        ctx.save();
        ctx.font = `${o.bold ? 700 : cellRtl ? 400 : 500} ${
          cellRtl ? urduPx : latinPx
        }px ${
          cellRtl
            ? "'Noto Naskh Arabic UI', serif"
            : "'Inter', ui-sans-serif, system-ui, sans-serif"
        }`;
        ctx.direction = cellRtl ? 'rtl' : 'ltr';
        ctx.textAlign = cellAlign;
        ctx.fillText(isolateLtrRuns(value), cellX, height / 2, maxWidth);
        ctx.restore();
      };
      if (o.cells !== undefined && o.cells.length > 0) {
        // One receipt-level column order (name/qty/price/amount), matching html.ts
        // and ReceiptPreview; bidi is per cell, so a mixed row never zig-zags.
        // Each cell is capped to its own column so Urdu cannot spill into the next one.
        for (const cell of cellBoxes(o.cells, o.dots, o.charsPerLine ?? 48)) {
          drawCell(cell.text, cell.x, cell.align, cell.rtl, cell.maxWidth);
        }
      } else {
        ctx.font = `${o.bold ? 700 : o.rtl ? 400 : 500} ${
          o.rtl ? urduPx : latinPx
        }px ${
          o.rtl
            ? "'Noto Naskh Arabic UI', serif"
            : "'Inter', ui-sans-serif, system-ui, sans-serif"
        }`;
        ctx.direction = o.rtl ? 'rtl' : 'ltr';
        const align = o.align;
        ctx.textAlign = align;
        const x =
          align === 'center' ? o.dots / 2 : align === 'right' ? o.dots : 0;
        // Keep deliberate leading spaces (bundle component indentation); maxWidth
        // condenses a too-wide Urdu line instead of clipping it.
        ctx.fillText(isolateLtrRuns(text), x, height / 2, Math.max(1, o.dots));
      }
      const data = ctx.getImageData(0, 0, o.dots, height).data;
      return { width: o.dots, height, data, format: 'rgba' };
    },
  };
}
