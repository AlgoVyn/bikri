/**
 * Receipt as a picture (06 §1 "share", screens/07 AC 2): the same laid-out lines the thermal
 * printer gets, drawn on a canvas `dots` wide in the receipt fonts, with the shop logo on top.
 * PNG for the receipt image / Web Share; a one-page PDF (the JPEG of the same canvas)
 * for the A4 document, statement and report exports.
 */

import {
  type Block,
  type ItemLayout,
  isolateLtrRuns,
  type LaidCell,
  layOut,
  lineNeedsRtl,
  PROPORTIONAL_DOUBLE_HEIGHT_SCALE,
  prepareLogoColor,
  type RasterSource,
  RECEIPT_LINE_HEIGHT,
  RECEIPT_RTL_LINE_HEIGHT,
  receiptFontWidthFactor,
} from '@bikri/printer';
import { safeFilename } from '../lib/filename.ts';
import { prepareRasterFonts } from './canvasRaster.ts';
import { cellBoxes } from './cellLayout.ts';

export type ImageOptions = {
  dots: number;
  /** Full paper/head width; defaults to `dots`. Use a wider value to centre the receipt. */
  paperDots?: number;
  charsPerLine: number;
  itemLayout: ItemLayout;
  logo: RasterSource | null;
  /** Side padding in pixels; 0 for a print image, default 16 for sharing. */
  padding?: number;
};

const PAD = 16;
const SANS = "'Inter', ui-sans-serif, system-ui, sans-serif";
const URDU = "'Noto Naskh Arabic UI', serif";

type Row =
  | {
      kind: 'text';
      text: string;
      align: string;
      bold: boolean;
      size: string;
      height: number;
      cells?: readonly LaidCell[];
    }
  | {
      kind: 'rule';
      char: '-' | '=';
      thickness: number;
      height: number;
    }
  | { kind: 'raster'; source: RasterSource; height: number }
  | { kind: 'qr'; data: string; size: number; height: number }
  | { kind: 'gap'; height: number };

/** Lines and heights in CSS pixels; exported for tests. */
export function receiptRows(blocks: Block[], options: ImageOptions): Row[] {
  const font =
    options.dots /
    (options.charsPerLine * receiptFontWidthFactor(options.charsPerLine));
  const line = Math.round(font * RECEIPT_LINE_HEIGHT);
  const rows: Row[] = [];
  for (const c of layOut(blocks, {
    charsPerLine: options.charsPerLine,
    itemLayout: options.itemLayout,
    proportional: true,
  })) {
    switch (c.kind) {
      case 'text': {
        if (c.rule !== undefined) {
          const double = c.rule === '=';
          rows.push({
            kind: 'rule',
            char: c.rule,
            thickness: Math.max(1, Math.round(line / (double ? 8 : 14))),
            height: Math.max(6, Math.round(line * 0.9)),
          });
          break;
        }
        const size = c.size ?? 'normal';
        const rtl = lineNeedsRtl(c.text);
        const rowLine = rtl ? Math.round(font * RECEIPT_RTL_LINE_HEIGHT) : line;
        const scale =
          size === 'small'
            ? 0.75
            : size === 'normal'
              ? 1
              : size === 'double'
                ? 2
                : PROPORTIONAL_DOUBLE_HEIGHT_SCALE;
        rows.push({
          kind: 'text',
          text: c.text,
          // `dir="rtl"` keeps Urdu shaping and bidi order; a plain left line stays
          // anchored at the left column (PRT-M3).
          align: c.align ?? 'left',
          bold: c.bold ?? false,
          size,
          height: Math.round(rowLine * scale),
          cells: c.cells,
        });
        break;
      }
      case 'logo':
        if (options.logo) {
          const source = prepareLogoColor(options.logo, options.dots);
          rows.push({ kind: 'raster', source, height: source.height + 8 });
        }
        break;
      case 'image':
        rows.push({
          kind: 'raster',
          source: c.source.source,
          height: c.source.source.height,
        });
        break;
      case 'feed':
        rows.push({ kind: 'gap', height: line * c.lines });
        break;
      case 'qr': {
        // A real, scannable QR on the shared picture/PDF, not the raw payload as text.
        const size = Math.round(Math.min(options.dots * 0.6, line * 9));
        rows.push({
          kind: 'qr',
          data: c.data,
          size,
          height: size + Math.round(line * 0.5),
        });
        break;
      }
      default:
        break; // cut and drawer have no picture
    }
  }
  return rows;
}

export function toImageData(
  ctx: CanvasRenderingContext2D,
  source: RasterSource,
): ImageData {
  const out = ctx.createImageData(source.width, source.height);
  for (let i = 0; i < source.width * source.height; i += 1) {
    if (source.format === 'gray') {
      const value = source.data[i] ?? 255;
      out.data[i * 4] = value;
      out.data[i * 4 + 1] = value;
      out.data[i * 4 + 2] = value;
      out.data[i * 4 + 3] = 255;
      continue;
    }
    // PNG logos often have transparent pixels. Blend over the receipt's white
    // background instead of forcing alpha to 255 (which painted them black).
    const alpha = (source.data[i * 4 + 3] ?? 255) / 255;
    for (let channel = 0; channel < 3; channel += 1) {
      const value = source.data[i * 4 + channel] ?? 255;
      out.data[i * 4 + channel] = Math.round(value * alpha + 255 * (1 - alpha));
    }
    out.data[i * 4 + 3] = 255;
  }
  return out;
}

/** Draws the receipt; the canvas is `paperDots + 32` px wide. */
export async function renderReceiptCanvas(
  blocks: Block[],
  options: ImageOptions,
  doc: Document = document,
): Promise<HTMLCanvasElement> {
  // A receipt can be Urdu while the UI is English. Load only the faces this receipt
  // needs (Inter for Latin, Noto Naskh only when an Urdu/RTL row exists) instead of
  // always downloading the 92 KB Urdu face on English receipts.
  const rows = receiptRows(blocks, options);
  const needsUrdu = rows.some(
    (row) =>
      row.kind === 'text' &&
      (lineNeedsRtl(row.text) ||
        row.cells?.some((cell) => lineNeedsRtl(cell.text)) === true),
  );
  await prepareRasterFonts(doc, needsUrdu);
  const font =
    options.dots /
    (options.charsPerLine * receiptFontWidthFactor(options.charsPerLine));
  const pad = options.padding ?? PAD;
  const paperDots = Math.max(options.dots, options.paperDots ?? options.dots);
  const leftPad = pad + Math.floor((paperDots - options.dots) / 2);
  const canvas = doc.createElement('canvas');
  canvas.width = paperDots + pad * 2;
  canvas.height = rows.reduce((h, r) => h + r.height, 0) + pad * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas unavailable');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'top';
  // Only receipts with a QR block download the generator; the common receipt path
  // never needs it.
  const qrFactory = rows.some((row) => row.kind === 'qr')
    ? (await import('qrcode-generator')).default
    : null;
  let y = pad;
  for (const row of rows) {
    if (row.kind === 'rule') {
      ctx.fillStyle = '#000';
      ctx.fillRect(
        leftPad,
        y + Math.floor((row.height - row.thickness) / 2),
        options.dots,
        row.thickness,
      );
    } else if (row.kind === 'raster') {
      const x =
        leftPad +
        Math.max(0, Math.floor((options.dots - row.source.width) / 2));
      ctx.putImageData(toImageData(ctx, row.source), x, y);
    } else if (row.kind === 'qr') {
      if (qrFactory === null) continue;
      const qr = qrFactory(0, 'M');
      qr.addData(row.data);
      qr.make();
      const modules = qr.getModuleCount();
      const quiet = 4;
      const unit = Math.max(1, Math.floor(row.size / (modules + quiet * 2)));
      const drawSize = unit * (modules + quiet * 2);
      const left = leftPad + Math.floor((options.dots - drawSize) / 2);
      ctx.fillStyle = '#fff';
      ctx.fillRect(left, y, drawSize, drawSize);
      ctx.fillStyle = '#000';
      for (let r = 0; r < modules; r += 1)
        for (let c = 0; c < modules; c += 1)
          if (qr.isDark(r, c))
            ctx.fillRect(
              left + (quiet + c) * unit,
              y + (quiet + r) * unit,
              unit,
              unit,
            );
    } else if (row.kind === 'text') {
      const rtl = lineNeedsRtl(row.text);
      const px =
        font *
        (row.size === 'small'
          ? 0.75
          : row.size === 'normal'
            ? 1
            : row.size === 'double'
              ? 2
              : PROPORTIONAL_DOUBLE_HEIGHT_SCALE);
      const drawCell = (
        value: string,
        cellX: number,
        cellAlign: CanvasTextAlign,
        cellRtl: boolean,
        maxWidth: number,
      ): void => {
        ctx.save();
        ctx.font = `${row.bold ? 700 : cellRtl ? 400 : 500} ${px}px ${cellRtl ? URDU : SANS}`;
        ctx.direction = cellRtl ? 'rtl' : 'ltr';
        ctx.textAlign = cellAlign;
        ctx.fillText(isolateLtrRuns(value), cellX, y, maxWidth);
        ctx.restore();
      };
      if (row.cells !== undefined && row.cells.length > 0) {
        // Same LTR name/qty/price/amount grid as html.ts and ReceiptPreview; only
        // the text inside each cell follows its own direction. Weight the cells to
        // their column widths instead of the full paper width.
        for (const cell of cellBoxes(
          row.cells,
          options.dots,
          options.charsPerLine,
        )) {
          drawCell(
            cell.text,
            leftPad + cell.x,
            cell.align,
            cell.rtl,
            cell.maxWidth,
          );
        }
      } else {
        ctx.save();
        ctx.font = `${row.bold ? 700 : rtl ? 400 : 500} ${px}px ${rtl ? URDU : SANS}`;
        ctx.direction = rtl ? 'rtl' : 'ltr';
        ctx.textAlign =
          row.align === 'center'
            ? 'center'
            : row.align === 'right'
              ? 'right'
              : 'left';
        const x =
          row.align === 'center'
            ? leftPad + options.dots / 2
            : row.align === 'right'
              ? leftPad + options.dots
              : leftPad;
        // Keep deliberate indentation and let the canvas condense an over-wide
        // line instead of clipping it at the paper edge.
        ctx.fillText(isolateLtrRuns(row.text), x, y, Math.max(1, options.dots));
        ctx.restore();
      }
    }
    y += row.height;
  }
  return canvas;
}

export function canvasBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('toBlob failed'))),
      type,
      quality,
    );
  });
}

const PDF_TEXT_ENCODER = new TextEncoder();

export type PdfJpegPage = {
  jpeg: Uint8Array;
  width: number;
  height: number;
};

/** Wrap canvases as a JPEG-backed multi-page PDF at `widthMm`, encoding 1 page at a time. */
export async function canvasesToPdfBlob(
  canvases: readonly HTMLCanvasElement[],
  widthMm: number,
): Promise<Blob> {
  const pages: PdfJpegPage[] = [];
  for (const canvas of canvases) {
    const blob = await canvasBlob(canvas, 'image/jpeg', 0.92);
    pages.push({
      jpeg: new Uint8Array(await blob.arrayBuffer()),
      width: canvas.width,
      height: canvas.height,
    });
  }
  return jpegPagesToPdfBlob(pages, widthMm);
}

/** Build a PDF Blob directly from JPEG parts without copying the full PDF into one buffer (`C2`). */
export function jpegPagesToPdfBlob(
  pages: readonly PdfJpegPage[],
  widthMm: number,
): Blob {
  return new Blob(jpegsToPdfParts(pages, widthMm) as BlobPart[], {
    type: 'application/pdf',
  });
}

/** Wrap one canvas as a one-page JPEG-backed PDF at `widthMm`. */
export async function canvasToPdfBlob(
  canvas: HTMLCanvasElement,
  widthMm: number,
): Promise<Blob> {
  return canvasesToPdfBlob([canvas], widthMm);
}

/** Build PDF byte chunks for `pages` at `widthMm` without assembling one flat copy. */
export function jpegsToPdfParts(
  pages: readonly PdfJpegPage[],
  widthMm: number,
): Uint8Array[] {
  if (pages.length === 0) throw new Error('a PDF needs at least one page');
  const enc = PDF_TEXT_ENCODER;
  const wPt = (widthMm / 25.4) * 72;
  const f = (n: number) => n.toFixed(2);
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (chunk: string | Uint8Array) => {
    const bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
    parts.push(bytes);
    length += bytes.length;
  };
  const obj = (n: number, body: string) => {
    offsets[n] = length;
    push(`${n} 0 obj\n${body}\nendobj\n`);
  };
  const pageIds = pages.map((_, index) => 3 + index * 3);
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(
    2,
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  );
  pages.forEach((page, index) => {
    const pageId = 3 + index * 3;
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const hPt = (wPt * page.height) / page.width;
    const content = `q ${f(wPt)} 0 0 ${f(hPt)} 0 0 cm /Im0 Do Q`;
    obj(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(wPt)} ${f(hPt)}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    obj(
      contentId,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
    offsets[imageId] = length;
    push(
      `${imageId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`,
    );
    push(page.jpeg);
    push('\nendstream\nendobj\n');
  });
  const maxObject = 2 + pages.length * 3;
  const xref = length;
  const rows = Array.from(
    { length: maxObject },
    (_, index) =>
      `${String(offsets[index + 1] ?? 0).padStart(10, '0')} 00000 n \n`,
  );
  push(
    `xref\n0 ${maxObject + 1}\n0000000000 65535 f \n${rows.join('')}trailer\n<< /Size ${maxObject + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
  return parts;
}

/**
 * Minimal multi-page PDF that shows JPEGs at the document width (no PDF library:
 * catalog, page tree, one content stream and one DCT image per page).
 */
export function jpegsToPdf(
  pages: readonly PdfJpegPage[],
  widthMm: number,
): Uint8Array {
  const parts = jpegsToPdfParts(pages, widthMm);
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Backwards-compatible one-page helper used by tests and simple exports. */
export function jpegToPdf(
  jpeg: Uint8Array,
  width: number,
  height: number,
  widthMm: number,
): Uint8Array {
  return jpegsToPdf([{ jpeg, width, height }], widthMm);
}

/** Saves a blob through a temporary link (the browser's download). */
export function downloadBlob(
  blob: Blob,
  filename: string,
  doc: Document = document,
): void {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = safeFilename(filename);
  a.rel = 'noopener';
  doc.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Gray/RGBA bitmap as a PNG data URL (logo for system printing). */
export function bitmapDataUrl(
  source: RasterSource,
  doc: Document = document,
): string | null {
  const canvas = doc.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.putImageData(toImageData(ctx, source), 0, 0);
    return canvas.toDataURL('image/png');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
