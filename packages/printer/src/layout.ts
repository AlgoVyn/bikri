import type { Align, Block, TextSize } from './types.ts';

export type PaperMm = 44 | 58 | 76 | 80 | 112;

export type ItemLayout = 'columns' | 'stacked';

export type PaperPreset = {
  mm: PaperMm;
  charsPerLine: number;
  dots: number;
  bytesPerRow: number;
};

/** 06 §2. 80 mm is the default. 44/76/112 are advanced presets. */
export const PAPER_PRESETS: Record<PaperMm, PaperPreset> = {
  44: { mm: 44, charsPerLine: 24, dots: 288, bytesPerRow: 36 },
  58: { mm: 58, charsPerLine: 32, dots: 384, bytesPerRow: 48 },
  76: { mm: 76, charsPerLine: 40, dots: 512, bytesPerRow: 64 },
  80: { mm: 80, charsPerLine: 48, dots: 576, bytesPerRow: 72 },
  112: { mm: 112, charsPerLine: 69, dots: 832, bytesPerRow: 104 },
};

export type ResolvedPaper = {
  paperMm: PaperMm;
  charsPerLine: number;
  dots: number;
  /** Full width of the paper/head, before any narrower printer setting. */
  paperDots: number;
  /** Left margin that centres the print area on the paper (0 for full width). */
  leftMarginDots: number;
  bytesPerRow: number;
  itemLayout: ItemLayout;
};

/**
 * 58 mm and 44 mm always use the two-line item layout.
 * Anything under 40 columns does too (a 32-column override on 80 mm paper).
 * 40 and above use name / qty / price / amount columns; the price column replaces
 * the old second `qty x price` line on 80 mm / 42+ column profiles.
 */
export function itemLayoutFor(
  charsPerLine: number,
  paperMm: PaperMm,
): ItemLayout {
  if (paperMm === 44 || paperMm === 58) {
    return 'stacked';
  }
  if (charsPerLine < 40) {
    return 'stacked';
  }
  return 'columns';
}

/**
 * Full paper/head width in dots. On 80 mm paper the 42-character profile is
 * the 180 dpi / 512-dot printer; 48 and 32 use the 203 dpi / 576-dot head.
 * A 32-character profile on 80 mm paper is a 58 mm print area that must be
 * centred inside the 576-dot head.
 */
function paperDotsFor(paperMm: PaperMm, printDots: number): number {
  if (paperMm === 80 && printDots === 512) {
    return 512;
  }
  return PAPER_PRESETS[paperMm].dots;
}

export function resolvePaper(
  input: { paperMm?: PaperMm; charsPerLine?: number; dots?: number } = {},
): ResolvedPaper {
  const paperMm = input.paperMm ?? 80;
  const preset = PAPER_PRESETS[paperMm];
  const charsPerLine = input.charsPerLine ?? preset.charsPerLine;
  const dots = input.dots ?? preset.dots;
  if (!Number.isInteger(charsPerLine) || charsPerLine < 1) {
    throw new Error('charsPerLine must be a positive integer');
  }
  if (!Number.isInteger(dots) || dots < 1) {
    throw new Error('dots must be a positive integer');
  }
  const paperDots = paperDotsFor(paperMm, dots);
  const leftMarginDots = Math.max(0, Math.floor((paperDots - dots) / 2));
  return {
    paperMm,
    charsPerLine,
    dots,
    paperDots,
    leftMarginDots,
    bytesPerRow: Math.ceil(dots / 8),
    itemLayout: itemLayoutFor(charsPerLine, paperMm),
  };
}

/** `1234567890` repeated and cut to exactly `charsPerLine`. */
export function paperRuler(charsPerLine: number): string {
  if (!Number.isInteger(charsPerLine) || charsPerLine < 1) {
    throw new Error('charsPerLine must be a positive integer');
  }
  const unit = '1234567890';
  let ruler = '';
  while (ruler.length < charsPerLine) {
    ruler += unit;
  }
  return ruler.slice(0, charsPerLine);
}

export function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if ((text.charCodeAt(i) ?? 0) > 127) {
      return true;
    }
  }
  return false;
}

const RTL_RE =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u;

export function lineNeedsRtl(text: string): boolean {
  return RTL_RE.test(text);
}

/**
 * Word-wrap. A token longer than `width` is hard-broken.
 * Spaces used as the break are not kept.
 */
/** Lazily created so importing a layout constant does not build an ICU segmenter. */
let segmenter: Intl.Segmenter | null | undefined;

function graphemeSegmenter(): Intl.Segmenter | null {
  if (segmenter === undefined) {
    segmenter =
      typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;
  }
  return segmenter;
}

/** Code points/graphemes, so a surrogate pair or an Urdu base+mark is never split. */
function graphemes(text: string): string[] {
  const active = graphemeSegmenter();
  if (active) return [...active.segment(text)].map((part) => part.segment);
  return Array.from(text);
}

/** Printable length: grapheme clusters for non-ASCII, code units otherwise. */
function textWidth(text: string): number {
  return hasNonAscii(text) ? graphemes(text).length : text.length;
}

/** Cut from the start without splitting a surrogate pair or Urdu cluster. */
function clipStart(text: string, width: number): string {
  if (!hasNonAscii(text)) {
    // ASCII is one code unit per printable cell; no grapheme segmentation.
    return text.length <= width ? text : text.slice(0, Math.max(0, width));
  }
  // Segment once; the old textWidth + graphemes pair walked Urdu strings three times.
  const units = graphemes(text);
  if (units.length <= width) return text;
  return units.slice(0, Math.max(0, width)).join('');
}

/** Cut from the end without splitting a surrogate pair or Urdu cluster. */
function clipEnd(text: string, width: number): string {
  if (!hasNonAscii(text)) {
    return text.length <= width
      ? text
      : text.slice(Math.max(0, text.length - Math.max(0, width)));
  }
  const units = graphemes(text);
  if (units.length <= width) return text;
  return units.slice(Math.max(0, units.length - Math.max(0, width))).join('');
}

/** Replace ASCII control characters with spaces; they crash ESC/POS text mode. */
export function sanitizeInline(text: string): string {
  let clean = true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) {
      clean = false;
      break;
    }
  }
  if (clean) return text;
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 ? ' ' : char;
  }
  return out;
}

/** ASCII-only sanitisation for {@link wrapText}; one pass, no char array. */
function sanitizeAscii(text: string): string {
  let clean = true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) {
      clean = false;
      break;
    }
  }
  if (clean) return text;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : (text[i] ?? '');
  }
  return out;
}

/**
 * ASCII wrap: code units are printable cells, so index/slice arithmetic
 * replaces the per-character array and the join per line (L9). The break rules
 * are identical to the grapheme path below.
 */
function wrapAscii(text: string, width: number): string[] {
  const clean = sanitizeAscii(text);
  let end = clean.length;
  while (end > 0 && clean.charCodeAt(end - 1) === 32) end -= 1;
  if (end === 0) {
    return [];
  }
  const lines: string[] = [];
  let start = 0;
  while (end - start > width) {
    let breakAt = -1;
    let content = false;
    for (let i = start; i <= start + width && i < end; i += 1) {
      if (clean.charCodeAt(i) === 32) {
        if (content) breakAt = i;
      } else {
        content = true;
      }
    }
    if (breakAt <= start) {
      lines.push(clean.slice(start, start + width));
      start += width;
      continue;
    }
    const piece = clean.slice(start, breakAt).trimEnd();
    start = breakAt + 1;
    while (start < end && clean.charCodeAt(start) === 32) start += 1;
    if (piece.length > 0) {
      lines.push(piece);
    }
  }
  if (start < end) {
    lines.push(clean.slice(start, end));
  }
  return lines;
}

export function wrapText(text: string, width: number): string[] {
  if (!Number.isInteger(width) || width < 1) {
    throw new Error('width must be a positive integer');
  }
  if (!hasNonAscii(text)) {
    return wrapAscii(text, width);
  }
  const chars = graphemes(text).map((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : ch;
  });
  let end = chars.length;
  while (end > 0 && chars[end - 1] === ' ') end -= 1;
  if (end === 0) {
    return [];
  }
  const lines: string[] = [];
  let start = 0;
  // A cursor over the grapheme array: the old version rebuilt `rest` with
  // slice/join per line, which is O(n²) on a long footer (D-231).
  while (end - start > width) {
    // Break at the last space inside the line, but never at leading indentation: a
    // first word wider than the line used to break on its own indent and lose it.
    let breakAt = -1;
    let content = false;
    for (let i = start; i <= start + width && i < end; i += 1) {
      if (chars[i] === ' ') {
        if (content) breakAt = i;
      } else {
        content = true;
      }
    }
    if (breakAt <= start) {
      lines.push(chars.slice(start, start + width).join(''));
      start += width;
      continue;
    }
    const piece = chars.slice(start, breakAt).join('').trimEnd();
    start = breakAt + 1;
    while (start < end && chars[start] === ' ') start += 1;
    if (piece.length > 0) {
      lines.push(piece);
    }
  }
  if (start < end) {
    lines.push(chars.slice(start, end).join(''));
  }
  return lines;
}

function limitWrappedLines(
  lines: string[],
  maxLines: number,
  width: number,
): string[] {
  if (lines.length <= maxLines) {
    return lines;
  }
  const kept = lines.slice(0, maxLines);
  const ellipsis = '...';
  const lastIndex = maxLines - 1;
  const last = kept[lastIndex] ?? '';
  const room = Math.max(0, width - ellipsis.length);
  kept[lastIndex] = `${clipStart(last, room)}${ellipsis}`;
  return kept;
}

function rightAlign(text: string, width: number): string[] {
  return wrapText(text, width).map((line) => {
    const length = textWidth(line);
    return length >= width ? line : `${' '.repeat(width - length)}${line}`;
  });
}

/**
 * Label at the left, value at the right, at least one space between.
 * If they do not fit, the value goes on the next line, right-aligned.
 */
export function formatPair(
  left: string,
  right: string,
  width: number,
): string[] {
  if (!Number.isInteger(width) || width < 1) {
    throw new Error('width must be a positive integer');
  }
  const cleanLeft = sanitizeInline(left);
  const cleanRight = sanitizeInline(right);
  const leftWidth = textWidth(cleanLeft);
  const rightWidth = textWidth(cleanRight);
  if (rightWidth === 0) {
    return wrapText(cleanLeft, width);
  }
  if (leftWidth === 0) {
    return rightAlign(cleanRight, width);
  }
  if (leftWidth + 1 + rightWidth <= width) {
    const gap = width - leftWidth - rightWidth;
    return [`${cleanLeft}${' '.repeat(gap)}${cleanRight}`];
  }
  return [...wrapText(cleanLeft, width), ...rightAlign(cleanRight, width)];
}

/**
 * Columns (item + price + qty + amount): price is 10, qty is 5, amount is 10
 * (plain grouped number, no `Rs ` prefix), and the name takes the rest.
 * 48 → 23/5/10/10, 42 → 17/5/10/10; the item + price span used by bundle
 * components gives 33/27 columns of name room.
 */
export function columnWidths(charsPerLine: number): {
  name: number;
  qty: number;
  price: number;
  amount: number;
} {
  if (!Number.isInteger(charsPerLine) || charsPerLine < 24) {
    throw new Error('column layout needs at least 24 characters per line');
  }
  const qty = 5;
  if (charsPerLine >= 35) {
    const price = 10;
    const amount = 10;
    return { name: charsPerLine - qty - price - amount, qty, price, amount };
  }
  const price = Math.max(4, Math.floor((charsPerLine - 9) / 3));
  const amount = Math.min(13, Math.max(6, charsPerLine - qty - price - 4));
  return {
    name: charsPerLine - qty - price - amount,
    qty,
    price,
    amount,
  };
}

function padEnd(text: string, width: number): string {
  const length = textWidth(text);
  if (length === width) {
    return text;
  }
  if (length > width) {
    return clipStart(text, width);
  }
  return text + ' '.repeat(width - length);
}

function fitEnd(text: string, width: number): string {
  const length = textWidth(text);
  if (length === width) {
    return text;
  }
  if (length > width) {
    return clipEnd(text, width);
  }
  return ' '.repeat(width - length) + text;
}

export function formatColumnHeader(
  labels: { item: string; qty: string; price?: string; amount: string },
  charsPerLine: number,
): string {
  const widths = columnWidths(charsPerLine);
  return (
    padEnd(sanitizeInline(labels.item), widths.name) +
    fitEnd(sanitizeInline(labels.price ?? ''), widths.price) +
    fitEnd(sanitizeInline(labels.qty), widths.qty) +
    fitEnd(sanitizeInline(labels.amount), widths.amount)
  );
}

/**
 * The same column header as {@link formatColumnHeader}, as cells for the HTML
 * and raster renderers. The ESC/POS path keeps the padded text; the structured
 * row keeps the header aligned when a label is Urdu.
 */
export function columnHeaderCells(labels: {
  item: string;
  qty: string;
  price?: string;
  amount: string;
}): LaidCell[] {
  return [
    { text: sanitizeInline(labels.item) },
    { text: sanitizeInline(labels.price ?? ''), align: 'end' },
    { text: sanitizeInline(labels.qty), align: 'end' },
    { text: sanitizeInline(labels.amount), align: 'end' },
  ];
}

export type ItemFields = {
  name: string;
  qty: string;
  /** Columns mode: unit price shown before qty instead of a second line. */
  price?: string;
  amount: string;
  /** Columns mode: the name spans the item + price columns (bundle components). */
  spanPrice?: boolean;
  /** Legacy extra line; ignored by the columns layout (see price). */
  detail?: string;
  breakdown?: string;
};

type ItemParts = { lines: string[]; cells?: LaidCell[]; cellIndex: number };

/** Average Inter glyph advance as a fraction of em for the thermal column grid. */
export const RECEIPT_FONT_WIDTH_FACTOR = 0.75;

/**
 * 42+ column thermal profiles (80 mm 42/48, 112 mm 69) use a 1.25× larger
 * body font: 0.6 × em average glyph advance still fits the legacy 42/48 grid.
 */
export const RECEIPT_LARGE_FONT_WIDTH_FACTOR = 0.6;

/** First column count that gets the larger thermal font (80 mm 42+). */
export const RECEIPT_LARGE_FONT_MIN_COLUMNS = 42;

/** Glyph width factor for a receipt laid out at `charsPerLine` columns. */
export function receiptFontWidthFactor(charsPerLine: number): number {
  return charsPerLine >= RECEIPT_LARGE_FONT_MIN_COLUMNS
    ? RECEIPT_LARGE_FONT_WIDTH_FACTOR
    : RECEIPT_FONT_WIDTH_FACTOR;
}

/** Multiplier over the legacy thermal font size (1, or 1.25 at 42+ columns). */
export function receiptFontScale(charsPerLine: number): number {
  return RECEIPT_FONT_WIDTH_FACTOR / receiptFontWidthFactor(charsPerLine);
}

/** Proportional thermal renderers fit this many legacy character cells per line. */
export const PROPORTIONAL_WIDTH_FACTOR = 1.5;

/** Natural glyph scale for proportional outputs of ESC/POS double-height lines. */
export const PROPORTIONAL_DOUBLE_HEIGHT_SCALE = 1.5;

/** Line box as a multiple of the font size for thermal receipt rows. */
export const RECEIPT_LINE_HEIGHT = 1.5;

/** Taller line box for Naskh Urdu rows in thermal outputs. */
export const RECEIPT_RTL_LINE_HEIGHT = 2;

function itemParts(
  item: ItemFields,
  charsPerLine: number,
  mode: ItemLayout,
): ItemParts {
  if (!Number.isInteger(charsPerLine) || charsPerLine < 1) {
    throw new Error('charsPerLine must be a positive integer');
  }
  const name = sanitizeInline(item.name);
  const qty = sanitizeInline(item.qty);
  const price = item.price === undefined ? '' : sanitizeInline(item.price);
  const amount = sanitizeInline(item.amount);
  const spanPrice = item.spanPrice === true;
  const breakdown =
    item.breakdown === undefined ? undefined : sanitizeInline(item.breakdown);
  /** A wrapped pair row cannot keep two cells; a single line stays a real pair in HTML. */
  const pairCells = (
    left: string,
    pairLines: string[],
  ): LaidCell[] | undefined =>
    pairLines.length === 1
      ? [{ text: left }, { text: amount, align: 'end' }]
      : undefined;
  if (mode === 'stacked') {
    const nameLines = wrapText(name, charsPerLine);
    const pairLines = formatPair(breakdown ?? ` ${qty}`, amount, charsPerLine);
    return {
      lines: [...nameLines, ...pairLines],
      // Keep the leading indent in `breakdown` so HTML/preview/raster cells
      // show the hierarchy under the item name.
      cells: pairCells(breakdown ?? qty.trimStart(), pairLines),
      cellIndex: nameLines.length,
    };
  }
  const widths = columnWidths(charsPerLine);
  const nameWidth = spanPrice ? widths.name + widths.price : widths.name;
  if (
    textWidth(qty) > widths.qty ||
    (!spanPrice && textWidth(price) > widths.price) ||
    textWidth(amount) > widths.amount
  ) {
    const nameLines = wrapText(name, charsPerLine);
    // The price-column layout never prints the old `qty x price` second line.
    // Only when a value itself cannot fit its column, fall back to a name line
    // plus the qty/price values and amount, wrapped by formatPair as needed.
    const meta = [qty.trim(), spanPrice ? '' : price.trim()]
      .filter((part) => part.length > 0)
      .join('  ');
    const pairLines = formatPair(
      meta.length > 0 ? ` ${meta}` : '',
      amount,
      charsPerLine,
    );
    return {
      lines: [...nameLines, ...pairLines],
      cells: pairCells(meta, pairLines),
      cellIndex: nameLines.length,
    };
  }
  const wrapped = name.length === 0 ? [''] : wrapText(name, nameWidth);
  const names = limitWrappedLines(wrapped, 2, nameWidth);
  const lines: string[] = [];
  for (let index = 0; index < names.length; index += 1) {
    const nameLine = names[index] ?? '';
    if (index === 0) {
      lines.push(
        padEnd(nameLine, nameWidth) +
          (spanPrice ? '' : fitEnd(price, widths.price)) +
          fitEnd(qty, widths.qty) +
          fitEnd(amount, widths.amount),
      );
      continue;
    }
    if (nameLine.length > 0) {
      lines.push(nameLine);
    }
  }
  return {
    lines,
    cells: spanPrice
      ? [
          { text: names[0] ?? '', span: 2 },
          { text: qty, align: 'end' },
          { text: amount, align: 'end' },
        ]
      : [
          { text: names[0] ?? '' },
          { text: price, align: 'end' },
          { text: qty, align: 'end' },
          { text: amount, align: 'end' },
        ],
    cellIndex: 0,
  };
}

/**
 * Columns: name in the left column (max 2 lines), qty, unit price and amount on
 * the first line (no second detail line). Stacked (58 mm): name lines, then
 * `breakdown` (or the qty) on the left and the amount on the right.
 */
export function formatItemLines(
  item: ItemFields,
  charsPerLine: number,
  mode: ItemLayout,
): string[] {
  return itemParts(item, charsPerLine, mode).lines;
}

export type LayoutOptions = {
  charsPerLine: number;
  itemLayout: ItemLayout;
  /** True for proportional Inter outputs (HTML, PNG/PDF, previews, raster). */
  proportional?: boolean;
};

export type LaidText = {
  kind: 'text';
  text: string;
  align: Align;
  bold: boolean;
  size: TextSize;
  /**
   * Column content for HTML rendering (pair label/value, item
   * name/qty/price/amount). The plain string `text` stays the ESC/POS source of truth.
   */
  cells?: LaidCell[];
  /** Set on horizontal rules: renderers draw a full solid line instead of dashes. */
  rule?: '-' | '=';
};

/** One column of a laid text line; `end` means right-aligned (value column). */
export type LaidCell = {
  text: string;
  align?: 'start' | 'end';
  /** Grid columns spanned by this cell (2 for a bundle name over item+price). */
  span?: number;
};

export type LaidCommand =
  | LaidText
  | { kind: 'logo' }
  | { kind: 'image'; source: Block & { t: 'image' } }
  | { kind: 'qr'; data: string }
  | { kind: 'feed'; lines: number }
  | { kind: 'cut' }
  | { kind: 'drawer' };

/**
 * Columns available at `size`: Font B (`small`) fits 4/3 of Font A's cells and
 * double width halves the count. The raster renderer uses the same numbers.
 */
export function textColumns(size: TextSize, charsPerLine: number): number {
  if (size === 'small') return Math.floor((charsPerLine * 4) / 3);
  if (size === 'double') return Math.max(1, Math.floor(charsPerLine / 2));
  return charsPerLine;
}

function pushText(
  out: LaidCommand[],
  text: string,
  align: Align,
  bold: boolean,
  size: TextSize,
  charsPerLine: number,
  nowrap = false,
  cells?: { text: string; align?: 'start' | 'end' }[],
): void {
  const paragraphs = text.split('\n');
  const width = textColumns(size, charsPerLine);
  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      continue;
    }
    // Urdu width is not the code-unit count. Hand the whole line to the renderer.
    // Urdu glyphs are wider than a monospace cell; use a safer wrap width and let
    // the raster renderer draw each line instead of handing it one clipped paragraph.
    const wrapWidth =
      !nowrap && hasNonAscii(paragraph)
        ? Math.max(1, Math.floor(width * 0.6))
        : width;
    const lines = wrapText(paragraph, wrapWidth);
    for (const [index, line] of lines.entries()) {
      out.push({
        kind: 'text',
        text: line,
        align,
        bold,
        size,
        // A one-line structured row (the column header) keeps its cells; a
        // wrapped line cannot map them to the printed text any more.
        cells:
          cells !== undefined && index === 0 && lines.length === 1
            ? [...cells]
            : undefined,
      });
    }
  }
}

function pushBlock(
  out: LaidCommand[],
  block: Block,
  options: LayoutOptions,
): void {
  switch (block.t) {
    case 'logo':
      out.push({ kind: 'logo' });
      return;
    case 'text':
      pushText(
        out,
        block.text,
        block.align ?? 'left',
        block.bold ?? false,
        block.size ?? 'normal',
        options.charsPerLine,
        block.nowrap ?? false,
        block.cells,
      );
      return;
    case 'pair': {
      const size = block.size ?? 'normal';
      const width = textColumns(size, options.charsPerLine);
      const lines = formatPair(block.left, block.right, width);
      for (const line of lines) {
        out.push({
          kind: 'text',
          text: line,
          align: 'left',
          bold: block.bold ?? false,
          size,
          // A one-line pair is a real row, not text with run-together spaces:
          // HTML must keep the label and value apart when either side is Urdu.
          cells:
            lines.length === 1
              ? [
                  { text: sanitizeInline(block.left) },
                  { text: sanitizeInline(block.right), align: 'end' },
                ]
              : undefined,
        });
      }
      return;
    }
    case 'entry': {
      const size = block.size ?? 'normal';
      const bold = block.bold ?? false;
      const width = textColumns(size, options.charsPerLine);
      const fitWidth = options.proportional
        ? Math.max(width, Math.floor(width * PROPORTIONAL_WIDTH_FACTOR))
        : width;
      const right = sanitizeInline(block.right);
      const rightWidth = textWidth(right);
      const leftLimit = Math.max(1, fitWidth - rightWidth - 1);
      const leftLines = wrapText(sanitizeInline(block.left), leftLimit);
      const first = leftLines[0] ?? '';
      if (options.proportional) {
        out.push({
          kind: 'text',
          text: `${first} ${right}`,
          align: 'left',
          bold,
          size,
          cells: [{ text: first }, { text: right, align: 'end' }],
        });
      } else {
        const lines = formatPair(first, right, width);
        for (const [index, line] of lines.entries()) {
          out.push({
            kind: 'text',
            text: line,
            align: 'left',
            bold,
            size,
            // Keep the pair cells when the raw row fits on one line so rasterized
            // English/Roman-Urdu lines still align the amount at the right edge.
            cells:
              index === 0 && lines.length === 1
                ? [{ text: first }, { text: right, align: 'end' }]
                : undefined,
          });
        }
      }
      for (const line of leftLines.slice(1)) {
        out.push({ kind: 'text', text: line, align: 'left', bold, size });
      }
      return;
    }
    case 'item': {
      const { lines, cells, cellIndex } = itemParts(
        block,
        options.charsPerLine,
        options.itemLayout,
      );
      for (const [index, line] of lines.entries()) {
        out.push({
          kind: 'text',
          text: line,
          align: 'left',
          bold: block.bold ?? false,
          size: 'normal',
          cells: index === cellIndex ? cells : undefined,
        });
      }
      return;
    }
    case 'rule': {
      const char: string = block.char;
      if (char !== '-' && char !== '=') {
        throw new Error('rule character must be - or =');
      }
      out.push({
        kind: 'text',
        text: char.repeat(options.charsPerLine),
        align: 'left',
        bold: false,
        size: 'normal',
        rule: char as '-' | '=',
      });
      return;
    }
    case 'image':
      out.push({ kind: 'image', source: block });
      return;
    case 'qr':
      if (block.data.length > 0) {
        out.push({ kind: 'qr', data: block.data });
      }
      return;
    case 'feed':
      if (!Number.isInteger(block.lines) || block.lines < 0) {
        throw new Error('feed lines must be a non-negative integer');
      }
      if (block.lines > 0) {
        out.push({ kind: 'feed', lines: block.lines });
      }
      return;
    case 'cut':
      out.push({ kind: 'cut' });
      return;
    case 'drawer':
      out.push({ kind: 'drawer' });
      return;
    default: {
      const unreachable: never = block;
      throw new Error(`unknown block ${JSON.stringify(unreachable)}`);
    }
  }
}

export function layOut(blocks: Block[], options: LayoutOptions): LaidCommand[] {
  if (!Number.isInteger(options.charsPerLine) || options.charsPerLine < 1) {
    throw new Error('charsPerLine must be a positive integer');
  }
  const out: LaidCommand[] = [];
  for (const block of blocks) {
    pushBlock(out, block, options);
  }
  return out;
}

function visibleLine(text: string, align: Align, width: number): string {
  const length = textWidth(text);
  if (length >= width) {
    return text;
  }
  const gap = width - length;
  if (align === 'right') {
    return `${' '.repeat(gap)}${text}`;
  }
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return `${' '.repeat(left)}${text}${' '.repeat(gap - left)}`;
  }
  return `${text}${' '.repeat(gap)}`;
}

/**
 * The laid text lines of a receipt, with their bold/size/align style. The HTML
 * preview uses this so bold lines match the printed receipt; the plain-text
 * preview below only needs their strings.
 */
export function receiptTextLines(
  blocks: Block[],
  options: LayoutOptions,
): LaidText[] {
  return layOut(blocks, options).filter(
    (command): command is LaidText => command.kind === 'text',
  );
}

/** Monospace preview. Every text line is padded to `charsPerLine`. */
export function renderReceiptText(
  blocks: Block[],
  options: LayoutOptions,
): string {
  const lines = receiptTextLines(blocks, options).map((command) =>
    visibleLine(command.text, command.align, options.charsPerLine),
  );
  if (lines.length === 0) {
    return '';
  }
  return `${lines.join('\n')}\n`;
}
