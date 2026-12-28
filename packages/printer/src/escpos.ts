import {
  hasNonAscii,
  type ItemLayout,
  type LaidCommand,
  type LaidText,
  layOut,
  lineNeedsRtl,
  RECEIPT_LINE_HEIGHT,
  textColumns,
} from './layout.ts';
import {
  fitRasterToDots,
  logoGsV0,
  type PackedBitmap,
  packMono,
  scaleToFit,
  solidRule,
} from './raster.ts';
import type {
  Block,
  CutMode,
  RasterRenderer,
  RasterSource,
  ReceiptLanguage,
  TextSize,
} from './types.ts';

export type EncodeOptions = {
  charsPerLine: number;
  dots: number;
  /**
   * How `item` blocks are broken. Defaults to columns at 40+ characters.
   * Pass `resolvePaper().itemLayout` so 58 mm stays stacked even if chars are overridden.
   */
  itemLayout?: ItemLayout;
  /** Default 0. Left margin that centres a narrower print area on the paper. */
  leftMarginDots?: number;
  /** Default true. False leaves the printer's native width/margin untouched. */
  sendWidth?: boolean;
  /** Default partial (`1D 56 42 00`). `none` drops the cut command. */
  cut?: CutMode;
  /** Default pin 2 (`1B 70 00 19 FA`). */
  drawerPin?: 2 | 5;
  /** `ur` uses the proportional RTL raster layout. With `raster` on, every text line is rasterised. */
  language?: ReceiptLanguage;
  /** Default true. False keeps ASCII lines and rules in ESC/POS text mode for rasterless printers. */
  raster?: boolean;
  /** Default true. False keeps ASCII text lines in ESC/POS text mode while rules stay raster. */
  rasterText?: boolean;
  renderer?: RasterRenderer;
  /** Greyscale or RGBA logo. Scaled, dithered, and centered. Omitted if null. */
  logo?: RasterSource | null;
  /** Default 6 when dots >= 512, otherwise 4. */
  qrModuleSize?: number;
};

type Style = {
  align: LaidText['align'];
  bold: boolean;
  size: TextSize;
  font: 'A' | 'B';
};

const INITIAL_STYLE: Style = {
  align: 'left',
  bold: false,
  size: 'normal',
  font: 'A',
};

class ByteBuf {
  private buffer: Uint8Array;
  private length = 0;

  constructor(capacity = 1024) {
    this.buffer = new Uint8Array(capacity);
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length * 2;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  push(...bytes: number[]): void {
    this.ensure(bytes.length);
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;
  }

  append(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;
  }

  /**
   * Write `GS v 0` bands straight into the buffer. Encoding them into a
   * separate `Uint8Array` first and then copying it here doubled the largest
   * allocation on an image-mode receipt (M17.1). The bytes are identical to
   * {@link encodeGsV0}.
   */
  gsv0(packed: PackedBitmap): void {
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
    const xL = packed.widthBytes & 0xff;
    const xH = (packed.widthBytes >> 8) & 0xff;
    let row = 0;
    while (row < packed.height) {
      const band = Math.min(255, packed.height - row);
      const start = row * packed.widthBytes;
      const end = start + band * packed.widthBytes;
      this.ensure(8 + (end - start));
      this.buffer[this.length] = 0x1d;
      this.buffer[this.length + 1] = 0x76;
      this.buffer[this.length + 2] = 0x30;
      this.buffer[this.length + 3] = 0x00;
      this.buffer[this.length + 4] = xL;
      this.buffer[this.length + 5] = xH;
      this.buffer[this.length + 6] = band & 0xff;
      this.buffer[this.length + 7] = (band >> 8) & 0xff;
      this.length += 8;
      this.buffer.set(packed.data.subarray(start, end), this.length);
      this.length += end - start;
      row += band;
    }
  }

  ascii(text: string): void {
    this.ensure(text.length);
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i) ?? 0;
      if (code < 32 || code > 126) {
        throw new Error(`non-ASCII in text mode: U+${code.toString(16)}`);
      }
      this.buffer[this.length] = code;
      this.length += 1;
    }
  }

  /** PC437 box-drawing horizontal rule for rasterless text printers. */
  rule(chars: number, double: boolean): void {
    this.ensure(chars + 1);
    const code = double ? 0xcd : 0xc4;
    for (let i = 0; i < chars; i += 1) {
      this.buffer[this.length] = code;
      this.length += 1;
    }
    this.buffer[this.length] = 0x0a;
    this.length += 1;
  }

  toUint8Array(): Uint8Array {
    return this.buffer.slice(0, this.length);
  }
}

function fontOf(size: TextSize): Style['font'] {
  return size === 'small' ? 'B' : 'A';
}

function sizeByte(size: TextSize): number {
  if (size === 'double') {
    return 0x11;
  }
  if (size === 'double-height') {
    return 0x01;
  }
  return 0x00;
}

function alignByte(align: Style['align']): number {
  if (align === 'center') {
    return 1;
  }
  if (align === 'right') {
    return 2;
  }
  return 0;
}

/** 6 on 80 mm / 512-dot overrides, 4 on 58 mm. */
export function qrModuleSizeFor(dots: number): number {
  return dots >= 512 ? 6 : 4;
}

/** ESC/POS Font A (12×24) and Font B (9×17) cell heights in print dots. */
const FONT_A_CELL_DOTS = 24;
const FONT_B_CELL_DOTS = 17;
const LINE_SPACING_DOTS = Math.round(FONT_A_CELL_DOTS * RECEIPT_LINE_HEIGHT);
const SMALL_LINE_SPACING_DOTS = Math.round(
  FONT_B_CELL_DOTS * RECEIPT_LINE_HEIGHT,
);

function lineSpacingFor(size: TextSize, font: Style['font']): number {
  if (size === 'double' || size === 'double-height') {
    return LINE_SPACING_DOTS * 2;
  }
  return font === 'B' ? SMALL_LINE_SPACING_DOTS : LINE_SPACING_DOTS;
}

function pushFeed(buf: ByteBuf, lines: number): void {
  let left = lines;
  while (left > 0) {
    const n = Math.min(255, left);
    buf.push(0x1b, 0x64, n);
    left -= n;
  }
}

/** Feed a fixed number of vertical dots (`ESC J n`) without a line-feed. */
function pushDotFeed(buf: ByteBuf, dots: number): void {
  let left = dots;
  while (left > 0) {
    const n = Math.min(255, left);
    buf.push(0x1b, 0x4a, n);
    left -= n;
  }
}

/** Removes pure-white leading/trailing rows from a packed line bitmap. */
function trimPackedRows(packed: PackedBitmap): {
  feedBefore: number;
  bitmap: PackedBitmap | null;
  feedAfter: number;
} {
  const rowBytes = packed.widthBytes;
  const rowBlank = (row: number): boolean => {
    const start = row * rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      if (packed.data[start + i] !== 0) return false;
    }
    return true;
  };
  let top = 0;
  while (top < packed.height && rowBlank(top)) top += 1;
  if (top === packed.height) {
    return { feedBefore: 0, bitmap: null, feedAfter: packed.height };
  }
  let bottom = packed.height - 1;
  while (bottom > top && rowBlank(bottom)) bottom -= 1;
  return {
    feedBefore: top,
    bitmap: {
      widthBytes: rowBytes,
      height: bottom - top + 1,
      data: packed.data.subarray(top * rowBytes, (bottom + 1) * rowBytes),
    },
    feedAfter: packed.height - 1 - bottom,
  };
}

function pushCut(buf: ByteBuf, cut: CutMode): void {
  if (cut === 'none') {
    return;
  }
  if (cut === 'full') {
    buf.push(0x1d, 0x56, 0x41, 0x00);
    return;
  }
  buf.push(0x1d, 0x56, 0x42, 0x00);
}

function pushDrawer(buf: ByteBuf, pin: 2 | 5): void {
  buf.push(0x1b, 0x70, pin === 5 ? 0x01 : 0x00, 0x19, 0xfa);
}

function pushQr(buf: ByteBuf, data: string, moduleSize: number): void {
  if (moduleSize < 1 || moduleSize > 16 || !Number.isInteger(moduleSize)) {
    throw new Error('QR module size must be an integer from 1 to 16');
  }
  const payload: number[] = [];
  for (let i = 0; i < data.length; i += 1) {
    const code = data.charCodeAt(i) ?? 0;
    if (code > 127) {
      throw new Error('QR data must be ASCII');
    }
    payload.push(code);
  }
  const storeLength = payload.length + 3;
  if (storeLength > 65535) {
    throw new Error('QR data is too long');
  }
  buf.push(
    0x1d,
    0x28,
    0x6b,
    0x04,
    0x00,
    0x31,
    0x41,
    0x32,
    0x00,
    0x1d,
    0x28,
    0x6b,
    0x03,
    0x00,
    0x31,
    0x43,
    moduleSize,
    0x1d,
    0x28,
    0x6b,
    0x03,
    0x00,
    0x31,
    0x45,
    0x31,
    0x1d,
    0x28,
    0x6b,
    storeLength & 0xff,
    (storeLength >> 8) & 0xff,
    0x31,
    0x50,
    0x30,
  );
  buf.append(Uint8Array.from(payload));
  buf.push(0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30);
}

function requireRenderer(renderer: RasterRenderer | undefined): RasterRenderer {
  if (renderer === undefined) {
    throw new Error('RasterRenderer is required for Urdu or non-ASCII lines');
  }
  return renderer;
}

/**
 * Encode blocks to ESC/POS. Every job starts with `1B 40` and code page
 * PC437 `1B 74 00`, then sets the left margin and printing area width so a
 * narrower print profile is centred on the paper. Align, bold, and size are
 * sent only when they change. Raster rows use `GS v 0` (`1D 76 30 00`).
 *
 * `leftMarginDots` is derived from the paper width and the printer's current
 * character width: 80 mm paper with a 58 mm printer setting gets a 96-dot
 * margin (576 - 384)/2, while a full-width profile gets 0.
 */
export function encodeEscPos(
  blocks: Block[],
  options: EncodeOptions,
): Uint8Array {
  if (!Number.isInteger(options.dots) || options.dots < 1) {
    throw new Error('dots must be a positive integer');
  }
  if (options.dots > 0xffff) {
    throw new Error('dots must fit in two bytes');
  }
  const pin = (options.drawerPin ?? 2) as number;
  if (pin !== 2 && pin !== 5) {
    throw new Error('drawer pin must be 2 or 5');
  }
  const leftMarginDots = options.leftMarginDots ?? 0;
  if (!Number.isInteger(leftMarginDots) || leftMarginDots < 0) {
    throw new Error('leftMarginDots must be a non-negative integer');
  }
  if (leftMarginDots > 0xffff) {
    throw new Error('leftMarginDots must fit in two bytes');
  }
  const raster = options.raster !== false;
  const rasterText = options.rasterText !== false;
  const commands = layOut(blocks, {
    charsPerLine: options.charsPerLine,
    itemLayout:
      options.itemLayout ?? (options.charsPerLine < 40 ? 'stacked' : 'columns'),
    // Urdu is always raster; rasterised Latin text uses the same proportional
    // layout as the preview/driver mode. Monospace text mode keeps fixed columns.
    proportional: (options.language ?? 'en') === 'ur' || (raster && rasterText),
  });
  return encodeCommands(commands, {
    dots: options.dots,
    charsPerLine: options.charsPerLine,
    leftMarginDots,
    sendWidth: options.sendWidth !== false,
    cut: options.cut ?? 'partial',
    pin,
    imageMode: (options.language ?? 'en') === 'ur',
    raster,
    rasterText,
    moduleSize: options.qrModuleSize ?? qrModuleSizeFor(options.dots),
    renderer: options.renderer,
    logo: options.logo ?? null,
  });
}

type EncodeState = {
  dots: number;
  charsPerLine: number;
  leftMarginDots: number;
  sendWidth: boolean;
  cut: CutMode;
  pin: 2 | 5;
  imageMode: boolean;
  raster: boolean;
  rasterText: boolean;
  moduleSize: number;
  renderer: RasterRenderer | undefined;
  logo: RasterSource | null;
};

function encodeCommands(
  commands: LaidCommand[],
  state: EncodeState,
): Uint8Array {
  const hasBitmap = commands.some(
    (command) =>
      command.kind === 'image' ||
      command.kind === 'logo' ||
      command.kind === 'qr',
  );
  const hasText = commands.some((command) => command.kind === 'text');
  const estimatedRaster =
    hasBitmap ||
    (hasText && (state.imageMode || (state.raster && state.rasterText)));
  const initialCapacity = estimatedRaster
    ? Math.max(65536, commands.length * Math.ceil(state.dots / 8) * 32 + 1024)
    : 1024;
  const buf = new ByteBuf(initialCapacity);
  // ESC @, codepage PC437, then ESC 3 n: a 36-dot normal line pitch (1.5× the
  // 24-dot Font A cell). Raw double-size headings switch to 72 dots in applyStyle.
  buf.push(0x1b, 0x40, 0x1b, 0x74, 0x00, 0x1b, 0x33, LINE_SPACING_DOTS);
  // 06 §3: only override the printer's native geometry when the print area is
  // narrower than the paper. A true 58 mm profile and a full-width 80 mm
  // profile must keep the printer's own width/margin.
  if (state.sendWidth) {
    buf.push(
      0x1d,
      0x4c,
      state.leftMarginDots & 0xff,
      (state.leftMarginDots >> 8) & 0xff,
    );
    buf.push(0x1d, 0x57, state.dots & 0xff, (state.dots >> 8) & 0xff);
  }
  let style = { ...INITIAL_STYLE };
  let lineSpacing = LINE_SPACING_DOTS;

  const applyFont = (next: Style): void => {
    if (style.font !== next.font) {
      buf.push(0x1b, 0x4d, next.font === 'B' ? 0x01 : 0x00);
      style = { ...style, font: next.font };
    }
  };

  const applyStyle = (next: Style): void => {
    // 06 §4.4: back to Font A right after the small line, before any other reset.
    if (next.font === 'A') applyFont(next);
    if (style.align !== next.align) {
      buf.push(0x1b, 0x61, alignByte(next.align));
      style = { ...style, align: next.align };
    }
    if (style.bold !== next.bold) {
      buf.push(0x1b, 0x45, next.bold ? 0x01 : 0x00);
      style = { ...style, bold: next.bold };
    }
    if (style.size !== next.size) {
      buf.push(0x1d, 0x21, sizeByte(next.size));
      style = { ...style, size: next.size };
    }
    const spacing = lineSpacingFor(next.size, next.font);
    if (lineSpacing !== spacing) {
      if (spacing > 255) throw new Error('line spacing must fit in one byte');
      buf.push(0x1b, 0x33, spacing);
      lineSpacing = spacing;
    }
    applyFont(next);
  };

  const resetStyle = (): void => {
    applyStyle(INITIAL_STYLE);
  };

  const writeRaster = (packed: PackedBitmap): void => {
    resetStyle();
    buf.gsv0(packed);
  };

  /** Rasterised text lines: trim blank top/bottom rows and feed them with ESC J. */
  const writeTextRaster = (packed: PackedBitmap): void => {
    resetStyle();
    const trimmed = trimPackedRows(packed);
    if (trimmed.feedBefore > 0) pushDotFeed(buf, trimmed.feedBefore);
    if (trimmed.bitmap !== null) buf.gsv0(trimmed.bitmap);
    if (trimmed.feedAfter > 0) pushDotFeed(buf, trimmed.feedAfter);
  };

  for (const command of commands) {
    switch (command.kind) {
      case 'text': {
        if (command.rule !== undefined) {
          if (!state.raster) {
            applyStyle({
              align: 'left',
              bold: false,
              size: 'normal',
              font: 'A',
            });
            buf.rule(state.charsPerLine, command.rule === '=');
            break;
          }
          // Full solid rule in both text and raster mode; ASCII dashes look
          // dotted on thermal heads. Two/four dots thick plus one feed line
          // keeps the same vertical rhythm as a text row without a large image.
          writeRaster(solidRule(state.dots, command.rule));
          pushFeed(buf, 1);
          break;
        }
        // Raster text by default so the printed receipt uses Inter and the same
        // 1.5x row rhythm as the preview; rasterless printers keep text mode.
        // The Urdu image path and any non-ASCII line always need a raster.
        const raster =
          state.imageMode ||
          (state.raster && state.rasterText) ||
          hasNonAscii(command.text);
        if (raster) {
          const renderer = requireRenderer(state.renderer);
          const rendered = renderer.renderLine(command.text, {
            dots: state.dots,
            // Font B fits 4/3 columns and double width halves them, matching the
            // text-mode `pushText` layout. The raster grid must use the same count.
            charsPerLine: textColumns(command.size, state.charsPerLine),
            // Keep the base profile width separate from the size-adjusted grid so
            // the 42+ large-font rule does not depend on small/double column counts.
            baseCharsPerLine: state.charsPerLine,
            align: command.align,
            bold: command.bold,
            size: command.size,
            rtl: lineNeedsRtl(command.text),
            cells: command.cells,
          });
          writeTextRaster(
            packMono(fitRasterToDots(rendered, state.dots), 'threshold'),
          );
          break;
        }
        applyStyle({
          align: command.align,
          bold: command.bold,
          size: command.size === 'small' ? 'normal' : command.size,
          font: fontOf(command.size),
        });
        buf.ascii(command.text);
        buf.push(0x0a);
        break;
      }
      case 'logo': {
        if (state.logo === null) {
          break;
        }
        // The packed GS v 0 bytes are cached by logo pixels and paper width, so
        // a repeated receipt does not re-scale or re-dither the logo (M17.2).
        resetStyle();
        buf.append(logoGsV0(state.logo, state.dots));
        break;
      }
      case 'image': {
        // Explicit bitmaps are scaled down to the paper if needed, then left-aligned on it.
        const source = command.source.source;
        const fitted = fitRasterToDots(
          scaleToFit(source, state.dots, Math.max(1, source.height)),
          state.dots,
        );
        const mode = command.source.dither === true ? 'dither' : 'threshold';
        writeRaster(packMono(fitted, mode));
        break;
      }
      case 'qr':
        applyStyle({ align: 'center', bold: false, size: 'normal', font: 'A' });
        pushQr(buf, command.data, state.moduleSize);
        break;
      case 'feed':
        resetStyle(); // the job ends in Font A, left, normal
        pushFeed(buf, command.lines);
        break;
      case 'cut':
        pushCut(buf, state.cut);
        break;
      case 'drawer':
        pushDrawer(buf, state.pin);
        break;
      default: {
        const unreachable: never = command;
        return unreachable;
      }
    }
  }
  return buf.toUint8Array();
}
