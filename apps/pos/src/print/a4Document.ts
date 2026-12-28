/**
 * Option B A4 document (invoice, quotation, refund, cancellation notice).
 * White paper, thin navy rules, navy totals — built for a cheap black-and-white laser.
 * Short documents render one canvas; long ones render one canvas per A4 page for
 * the preview, the PDF and the system-print pages.
 */
import type { A4Labels, RasterSource, ReceiptShop } from '@bikri/printer';
import {
  canvasFont,
  latinFontFace,
  prepareCanvasFonts,
} from '../lib/canvasFont.ts';
import { CANVAS } from '../lib/palette.ts';
import { bidiText, fitText, wrapCanvasText } from './canvasText.ts';
import { logoOnlyHeader } from './headerLayout.ts';
import { A4_HEIGHT } from './paginate.ts';
import {
  canvasBlob,
  jpegPagesToPdfBlob,
  type PdfJpegPage,
} from './receiptImage.ts';

export type A4Party = {
  heading: string;
  name: string;
  lines?: readonly string[];
};

export type A4Detail = {
  label: string;
  value: string;
};

export type A4Line = {
  name: string;
  qty?: string;
  rate?: string;
  discount?: string;
  amount?: string;
  detail?: string;
  components?: readonly { name: string; qty: string }[];
  bold?: boolean;
  muted?: boolean;
};

export type A4Total = {
  label: string;
  value: string;
  strong?: boolean;
};

export type A4Box = {
  heading: string;
  rows: readonly A4Detail[];
  note?: string;
};

export type A4Document = {
  lang: 'en' | 'ur';
  labels: A4Labels;
  shop: ReceiptShop;
  logo: RasterSource | null;
  title: string;
  number: string;
  date: string;
  detailsHeading?: string;
  party?: A4Party;
  details: readonly A4Detail[];
  showRate: boolean;
  showDiscount: boolean;
  showQty?: boolean;
  /** Zero-based line number of the first row on this page. */
  lineStart?: number;
  lines: readonly A4Line[];
  /** Page 2+: continue the table without repeating the document header. */
  continuation?: boolean;
  totals: readonly A4Total[];
  totalLabel: string;
  total: string;
  box?: A4Box;
  words?: string;
  note?: string;
  notice?: string;
  terms?: string;
  poweredBy?: string;
  footerNote?: string;
};

const WIDTH = 1240;
const MARGIN = 80;
const CONTENT = WIDTH - MARGIN * 2;
const WORDS_BLOCK = 76;
const TERMS_BLOCK = 104;
const NOTE_BLOCK = 64;
const BOX_NOTE_BLOCK = 60;
const MIN_HEIGHT = 1754;
/** Top margin for continuation pages: only the table header and rows. */
const CONTINUED_TABLE_TOP = 80;
const INK = CANVAS.ink;
const MUTED = CANVAS.muted;
const RULE = CANVAS.rule;
const LINE = CANVAS.line;
const NAVY = CANVAS.navy;
const WASH = CANVAS.stripe;
const BOX = CANVAS.rule;

function rounded(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function rasterizeLogoCanvas(source: RasterSource): HTMLCanvasElement | null {
  const off = document.createElement('canvas');
  off.width = source.width;
  off.height = source.height;
  const offCtx = off.getContext('2d');
  if (!offCtx) {
    off.width = 0;
    off.height = 0;
    return null;
  }
  const image = offCtx.createImageData(source.width, source.height);
  if (source.format === 'gray') {
    const total = source.width * source.height;
    const src = source.data;
    const dst = image.data;
    for (let i = 0; i < total; i += 1) {
      const value = src[i] ?? 255;
      const out = i * 4;
      dst[out] = value;
      dst[out + 1] = value;
      dst[out + 2] = value;
      dst[out + 3] = 255;
    }
  } else {
    image.data.set(source.data.subarray(0, source.width * source.height * 4));
  }
  offCtx.putImageData(image, 0, 0);
  return off;
}

function drawBitmap(
  ctx: CanvasRenderingContext2D,
  source: RasterSource,
  x: number,
  y: number,
  maxWidth: number,
  maxHeight: number,
  prepared?: HTMLCanvasElement | null,
): void {
  const scale = Math.min(maxWidth / source.width, maxHeight / source.height, 1);
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const off = prepared ?? rasterizeLogoCanvas(source);
  if (!off) return;
  try {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      off,
      Math.round(x + (maxWidth - width) / 2),
      Math.round(y + (maxHeight - height) / 2),
      width,
      height,
    );
    ctx.restore();
  } finally {
    if (!prepared) {
      off.width = 0;
      off.height = 0;
    }
  }
}

function text(
  ctx: CanvasRenderingContext2D,
  value: string,
  x: number,
  y: number,
  options: {
    font: string;
    fill: string;
    align?: CanvasTextAlign;
    maxWidth?: number;
    rtl?: boolean;
  },
): void {
  const trimmed = value.trim();
  if (trimmed.length === 0) return;
  // Urdu documents mix Urdu labels with Latin data: keep pure Latin values LTR in
  // the Latin face and isolate Latin runs inside a mixed RTL string.
  const bidi = bidiText(trimmed, options.rtl === true);
  ctx.save();
  ctx.font =
    options.rtl === true && bidi.latin
      ? latinFontFace(options.font)
      : options.font;
  ctx.fillStyle = options.fill;
  ctx.textAlign = options.align ?? 'left';
  ctx.direction = bidi.direction;
  const out =
    options.maxWidth !== undefined
      ? fitText(ctx, bidi.text, options.maxWidth)
      : bidi.text;
  ctx.fillText(out, x, y, options.maxWidth);
  ctx.restore();
}

function line(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string = LINE,
  width = 1,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.restore();
}

type Layout = {
  height: number;
  tableTop: number;
  tableBottom: number;
  settleTop: number;
  wordsTop: number;
  footerTop: number;
  detailsHeight: number;
};

function rowHeights(doc: A4Document): number[] {
  return doc.lines.map((entry) => {
    const components = entry.components?.length ?? 0;
    return 42 + components * 28 + (entry.detail ? 20 : 0);
  });
}

/** Header geometry. A logo-only header is centred under the mark when the shop name is hidden. */
export function a4HeaderSpec(doc: Pick<A4Document, 'shop' | 'logo'>): {
  logoOnly: boolean;
  shift: number;
  logoY: number;
  logoWidth: number;
  logoHeight: number;
  addressY: number;
  contactY: number;
  ruleY: number;
} {
  const only = logoOnlyHeader(
    doc.logo,
    doc.shop.showLogo,
    doc.shop.showShopName,
  );
  if (!only.logoOnly)
    return {
      logoOnly: false,
      shift: 0,
      logoY: 64,
      logoWidth: 92,
      logoHeight: 92,
      addressY: 122,
      contactY: 146,
      ruleY: 190,
    };
  return only;
}

export type A4IdentityLayout = ReturnType<typeof a4HeaderSpec> & {
  /** A real bitmap is present and the shop setting allows it. */
  hasLogo: boolean;
  /** Something occupies the logo slot, including the initial-mark fallback. */
  hasMark: boolean;
  hasName: boolean;
  shopX: number;
  shopMax: number;
  nameY: number;
};

/** The identity block positions for all four logo/name combinations. */
export function a4IdentityLayout(
  doc: Pick<A4Document, 'shop' | 'logo' | 'lang'>,
): A4IdentityLayout {
  const header = a4HeaderSpec(doc);
  const rtl = doc.lang === 'ur';
  const hasMark = doc.shop.showLogo !== false;
  const hasLogo = doc.logo != null && hasMark;
  const hasName = doc.shop.showShopName !== false;
  const shopX =
    hasMark && !header.logoOnly
      ? rtl
        ? WIDTH - MARGIN - 116
        : MARGIN + 116
      : rtl
        ? WIDTH - MARGIN
        : MARGIN;
  const addressY = header.logoOnly
    ? header.addressY
    : hasMark || hasName
      ? header.logoY + 58
      : header.logoY + 30;
  const contactY = header.logoOnly
    ? header.contactY
    : hasMark || hasName
      ? header.logoY + 82
      : header.logoY + 54;
  // Reserve the 450 px end-side title/number column whenever the contact block sits
  // inside its vertical band; only tall logo-only headers clear it at full width.
  const clearsTitle = header.logoOnly && addressY >= 152;
  const shopMax = clearsTitle
    ? CONTENT
    : hasMark && !header.logoOnly
      ? CONTENT - 116 - 460
      : CONTENT - 460;
  return {
    ...header,
    hasLogo,
    hasMark,
    hasName,
    shopX,
    shopMax,
    nameY: header.logoY + 30,
    addressY,
    contactY,
  };
}

function computeLayout(
  doc: A4Document,
  headerShift = a4HeaderSpec(doc).shift,
): Layout {
  const detailsHeight = 30 + doc.details.length * 28 + 18;
  const partyLines = doc.party?.lines?.length ?? 0;
  const partyHeight = 28 + partyLines * 24;
  const metaHeight = Math.max(detailsHeight, partyHeight);
  const tableTop = doc.continuation
    ? CONTINUED_TABLE_TOP
    : 210 + headerShift + metaHeight + 34;
  const header = 36;
  const rows = rowHeights(doc).reduce((sum, value) => sum + value, 0);
  const tableBottom = tableTop + header + rows;
  const settleTop = tableBottom + 28;
  const boxHeight = doc.box
    ? 34 + doc.box.rows.length * 28 + (doc.box.note ? BOX_NOTE_BLOCK : 0) + 20
    : 0;
  // Page-break continuations have no totals or total line; reserving their
  // height there left a large empty band above the page number.
  const totalsHeight =
    doc.total || doc.totals.length > 0 ? 28 + doc.totals.length * 30 + 64 : 0;
  const settleHeight = Math.max(boxHeight, totalsHeight);
  const wordsHeight = doc.words ? WORDS_BLOCK : 0;
  const termsHeight = doc.terms ? TERMS_BLOCK : 0;
  const noteHeight = doc.note ? NOTE_BLOCK : 0;
  const bottomHeight = wordsHeight + termsHeight + noteHeight;
  const contentBottom = settleTop + settleHeight + 26;
  const footerTop = Math.max(
    contentBottom + bottomHeight + 30,
    MIN_HEIGHT - 78,
  );
  // Amount-in-words flows directly under the totals/settlement block; only the
  // footer rule and the page number stay pinned to the foot of the sheet.
  const wordsTop = contentBottom;
  const height = Math.max(MIN_HEIGHT, footerTop + 78);
  return {
    height,
    tableTop,
    tableBottom,
    settleTop,
    wordsTop,
    footerTop,
    detailsHeight,
  };
}

type A4RenderState = {
  fontsReady?: boolean;
  preparedLogo?: HTMLCanvasElement | null;
  identity?: A4IdentityLayout;
};

export async function renderA4Document(
  doc: A4Document,
  dpiScale = 1,
  renderState?: A4RenderState,
): Promise<HTMLCanvasElement> {
  return (await renderA4DocumentWithLayout(doc, dpiScale, renderState)).canvas;
}

async function renderA4DocumentWithLayout(
  doc: A4Document,
  dpiScale = 1,
  renderState?: A4RenderState,
): Promise<{ canvas: HTMLCanvasElement; layout: Layout }> {
  if (!renderState?.fontsReady) await prepareCanvasFonts(doc.lang);
  const identity = renderState?.identity ?? a4IdentityLayout(doc);
  const layout = computeLayout(doc, identity.shift);
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH * dpiScale;
  canvas.height = layout.height * dpiScale;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | null;
  if (!ctx) throw new Error('canvas not available');
  ctx.save();
  ctx.scale(dpiScale, dpiScale);
  ctx.fillStyle = CANVAS.paper;
  ctx.fillRect(0, 0, WIDTH, layout.height);
  const rtl = doc.lang === 'ur';
  const startSide: CanvasTextAlign = rtl ? 'right' : 'left';
  const endSide: CanvasTextAlign = rtl ? 'left' : 'right';
  const edge = (x: number) => (rtl ? WIDTH - x : x);
  const boxLeft = (x: number, width: number) => (rtl ? WIDTH - x - width : x);
  const labels = doc.labels;
  const font = (weight: number, px: number) => canvasFont(doc.lang, weight, px);
  // Urdu glyphs are taller than Latin caps; 13 px labels read as illegible.
  const labelPx = rtl ? 16 : 13;

  if (!doc.continuation) {
    // Header: shop at the start, document title at the end. No band; one navy rule.
    const headerY = identity.logoY;
    const logoX = rtl ? WIDTH - MARGIN - identity.logoWidth : MARGIN;
    if (identity.hasLogo && doc.logo) {
      drawBitmap(
        ctx,
        doc.logo,
        logoX,
        headerY,
        identity.logoWidth,
        identity.logoHeight,
        renderState?.preparedLogo,
      );
    } else if (identity.hasMark) {
      const markX = rtl ? WIDTH - MARGIN - 84 : MARGIN;
      ctx.fillStyle = NAVY;
      rounded(ctx, markX, headerY, 84, 84, 14);
      ctx.fill();
      text(
        ctx,
        doc.shop.name.trim().charAt(0).toUpperCase() || 'B',
        markX + 42,
        headerY + 53,
        {
          font: font(700, 38),
          fill: CANVAS.paper,
          align: 'center',
        },
      );
    }
    if (identity.hasName)
      text(ctx, doc.shop.name, identity.shopX, identity.nameY, {
        font: font(700, 34),
        fill: NAVY,
        align: startSide,
        maxWidth: 480,
        rtl,
      });
    text(ctx, doc.shop.address, identity.shopX, identity.addressY, {
      font: font(400, 17),
      fill: MUTED,
      align: startSide,
      maxWidth: identity.shopMax,
      rtl,
    });
    const contact = [
      doc.shop.phone.trim()
        ? `${labels.telPrefix} ${doc.shop.phone.trim()}`
        : '',
      doc.shop.ntn.trim() ? `${labels.ntn}: ${doc.shop.ntn.trim()}` : '',
      doc.shop.strn.trim() ? `${labels.strn}: ${doc.shop.strn.trim()}` : '',
    ]
      .filter(Boolean)
      .join('  ·  ');
    if (contact) {
      text(ctx, contact, identity.shopX, identity.contactY, {
        font: font(400, 16),
        fill: MUTED,
        align: startSide,
        maxWidth: identity.shopMax,
        rtl,
      });
    }
    const titleX = rtl ? MARGIN : WIDTH - MARGIN;
    text(ctx, doc.title, titleX, headerY + 34, {
      font: font(700, 40),
      fill: NAVY,
      align: endSide,
      maxWidth: 450,
      rtl,
    });
    text(ctx, doc.number, titleX, headerY + 62, {
      font: "600 18px 'JetBrains Mono', monospace",
      fill: INK,
      align: endSide,
      maxWidth: 450,
      rtl: false,
    });
    text(ctx, doc.date, titleX, headerY + 86, {
      font: font(400, 16),
      fill: MUTED,
      align: endSide,
      rtl,
    });
    ctx.fillStyle = NAVY;
    ctx.fillRect(MARGIN, identity.ruleY, CONTENT, 4);

    // Billed-to block and invoice details box.
    const metaTop = 218 + identity.shift;
    const partyX = edge(MARGIN);
    if (doc.party) {
      text(ctx, doc.party.heading.toUpperCase(), partyX, metaTop, {
        font: font(700, labelPx),
        fill: MUTED,
        align: startSide,
        rtl,
      });
      text(ctx, doc.party.name, partyX, metaTop + 34, {
        font: font(700, 26),
        fill: INK,
        align: startSide,
        maxWidth: 500,
        rtl,
      });
      (doc.party.lines ?? []).forEach((value, index) => {
        text(ctx, value, partyX, metaTop + 62 + index * 24, {
          font: font(400, 17),
          fill: MUTED,
          align: startSide,
          maxWidth: 500,
          rtl,
        });
      });
    }
    // The details box sits on the end side when a billed-to block fills the start
    // half; with no party block it moves to the start side instead of leaving the
    // start half of the meta band empty.
    const boxX = doc.party
      ? rtl
        ? MARGIN
        : WIDTH - MARGIN - 420
      : rtl
        ? WIDTH - MARGIN - 420
        : MARGIN;
    const boxY = metaTop - 6;
    ctx.save();
    ctx.strokeStyle = BOX;
    ctx.lineWidth = 1;
    rounded(ctx, boxX, boxY, 420, layout.detailsHeight, 8);
    ctx.stroke();
    ctx.restore();
    text(
      ctx,
      (doc.detailsHeading ?? labels.invoiceDetails).toUpperCase(),
      rtl ? boxX + 400 : boxX + 20,
      boxY + 26,
      {
        font: font(700, labelPx),
        fill: MUTED,
        align: startSide,
        rtl,
      },
    );
    doc.details.forEach((row, index) => {
      const y = boxY + 52 + index * 28;
      text(ctx, row.label, rtl ? boxX + 400 : boxX + 20, y, {
        font: font(400, 16),
        fill: MUTED,
        align: startSide,
        maxWidth: 150,
        rtl,
      });
      text(ctx, row.value, rtl ? boxX + 20 : boxX + 400, y, {
        font: font(600, 16),
        fill: INK,
        align: endSide,
        maxWidth: 220,
        rtl,
      });
    });
  }

  // A cancellation notice has no item table; draw the explanatory box instead.
  if (doc.notice) {
    const noticeY = layout.tableTop;
    ctx.save();
    ctx.strokeStyle = BOX;
    ctx.lineWidth = 1;
    rounded(ctx, MARGIN, noticeY, CONTENT, 120, 8);
    ctx.stroke();
    ctx.restore();
    ctx.save();
    ctx.font = font(500, 18);
    wrapCanvasText(ctx, doc.notice, CONTENT - 44, 2).forEach((value, index) => {
      text(
        ctx,
        value,
        rtl ? WIDTH - MARGIN - 22 : MARGIN + 22,
        noticeY + 38 + index * 22,
        {
          font: font(500, 18),
          fill: INK,
          align: startSide,
          maxWidth: CONTENT - 44,
          rtl,
        },
      );
    });
    ctx.restore();
  }

  // Table header.
  const showRate = doc.showRate;
  const showDiscount = doc.showDiscount;
  const showQty = doc.showQty !== false;
  const qtyW = showQty ? 80 : 0;
  const rateW = showRate ? 150 : 0;
  const discountW = showDiscount ? 140 : 0;
  const amountW = 190;
  const idxW = 50;
  const itemW = CONTENT - idxW - qtyW - rateW - discountW - amountW;
  const idxLeft = rtl ? WIDTH - MARGIN - idxW : MARGIN;
  const itemLeft = rtl ? idxLeft - itemW : idxLeft + idxW;
  const qtyLeft = rtl ? itemLeft - qtyW : itemLeft + itemW;
  const rateLeft = rtl ? qtyLeft - rateW : qtyLeft + qtyW;
  const discountLeft = rtl ? rateLeft - discountW : rateLeft + rateW;
  const amountLeft = rtl ? discountLeft - amountW : discountLeft + discountW;
  const idxAnchor = rtl ? idxLeft + idxW - 6 : idxLeft + 6;
  const itemAnchor = rtl ? itemLeft + itemW : itemLeft;
  const qtyAnchor = rtl ? qtyLeft : qtyLeft + qtyW;
  const rateAnchor = rtl ? rateLeft : rateLeft + rateW;
  const discountAnchor = rtl ? discountLeft : discountLeft + discountW;
  const amountAnchor = rtl ? amountLeft : amountLeft + amountW;
  const componentAnchor = rtl ? itemLeft + itemW - 24 : itemLeft + 24;
  const tableTop = layout.tableTop;
  if (!doc.notice) {
    text(ctx, '#', idxAnchor, tableTop + 24, {
      font: font(700, labelPx),
      fill: MUTED,
      align: startSide,
    });
    text(ctx, labels.item.toUpperCase(), itemAnchor, tableTop + 24, {
      font: font(700, labelPx),
      fill: MUTED,
      align: startSide,
      rtl,
    });
    if (showQty) {
      text(ctx, labels.qty.toUpperCase(), qtyAnchor, tableTop + 24, {
        font: font(700, labelPx),
        fill: MUTED,
        align: endSide,
        rtl,
      });
    }
    if (showRate) {
      text(ctx, labels.rate.toUpperCase(), rateAnchor, tableTop + 24, {
        font: font(700, labelPx),
        fill: MUTED,
        align: endSide,
        rtl,
      });
    }
    if (showDiscount) {
      text(ctx, labels.discount.toUpperCase(), discountAnchor, tableTop + 24, {
        font: font(700, labelPx),
        fill: MUTED,
        align: endSide,
        rtl,
      });
    }
    text(ctx, labels.amount.toUpperCase(), amountAnchor, tableTop + 24, {
      font: font(700, labelPx),
      fill: MUTED,
      align: endSide,
      rtl,
    });
    line(ctx, MARGIN, tableTop + 36, WIDTH - MARGIN, tableTop + 36, NAVY, 3);
  }

  // Table rows. A bundle header is bold; its components are indented and muted.
  let y = tableTop + 36;
  if (!doc.notice) {
    const heights = rowHeights(doc);
    doc.lines.forEach((entry, index) => {
      const height = heights[index] ?? 42;
      if (index % 2 === 1) {
        ctx.fillStyle = WASH;
        ctx.fillRect(MARGIN, y, CONTENT, height);
      }
      const baseline = y + 26;
      text(ctx, String((doc.lineStart ?? 0) + index + 1), idxAnchor, baseline, {
        font: font(400, 15),
        fill: MUTED,
        align: startSide,
      });
      text(ctx, entry.name, itemAnchor, baseline, {
        font: font(entry.bold ? 700 : 600, 17),
        fill: entry.muted ? MUTED : INK,
        align: startSide,
        maxWidth: itemW - 14,
        rtl,
      });
      if (entry.detail) {
        text(ctx, entry.detail, itemAnchor, baseline + 19, {
          font: font(400, 14),
          fill: MUTED,
          align: startSide,
          maxWidth: itemW - 14,
          rtl,
        });
      }
      if (showQty && entry.qty) {
        text(ctx, entry.qty, qtyAnchor, baseline, {
          font: font(400, 16),
          fill: INK,
          align: endSide,
          maxWidth: qtyW - 8,
        });
      }
      if (showRate && entry.rate) {
        text(ctx, entry.rate, rateAnchor, baseline, {
          font: font(400, 16),
          fill: INK,
          align: endSide,
          maxWidth: rateW - 8,
        });
      }
      if (showDiscount && entry.discount) {
        text(ctx, entry.discount, discountAnchor, baseline, {
          font: font(400, 16),
          fill: MUTED,
          align: endSide,
          maxWidth: discountW - 8,
        });
      }
      if (entry.amount) {
        text(ctx, entry.amount, amountAnchor, baseline, {
          font: font(entry.bold ? 700 : 600, 17),
          fill: INK,
          align: endSide,
          maxWidth: amountW - 8,
        });
      }
      let componentY = baseline + (entry.detail ? 38 : 24);
      for (const component of entry.components ?? []) {
        text(ctx, component.name, componentAnchor, componentY, {
          font: font(400, 14),
          fill: MUTED,
          align: startSide,
          maxWidth: itemW - 50,
          rtl,
        });
        if (showQty) {
          text(ctx, component.qty, qtyAnchor, componentY, {
            font: font(400, 14),
            fill: MUTED,
            align: endSide,
            maxWidth: qtyW - 8,
          });
        }
        componentY += 24;
      }
      y += height;
      line(ctx, MARGIN, y, WIDTH - MARGIN, y, LINE, 1);
    });
  }

  // Totals (end side) and the payment/details box (start side).
  const settleTop = layout.settleTop;
  if (!doc.notice && (doc.total || doc.totals.length > 0)) {
    const totalsW = 460;
    const totalsX = rtl ? MARGIN : WIDTH - MARGIN - totalsW;
    const totalsLabelX = rtl ? totalsX + totalsW : totalsX;
    const totalsValueX = rtl ? totalsX : WIDTH - MARGIN;
    let totalY = settleTop + 18;
    doc.totals.forEach((row) => {
      text(ctx, row.label, totalsLabelX, totalY, {
        font: font(400, 16),
        fill: MUTED,
        align: startSide,
        maxWidth: 230,
        rtl,
      });
      text(ctx, row.value, totalsValueX, totalY, {
        font: font(row.strong ? 700 : 600, 17),
        fill: INK,
        align: endSide,
        maxWidth: 220,
      });
      totalY += 30;
    });
    totalY += 4;
    line(ctx, totalsX, totalY - 18, totalsX + totalsW, totalY - 18, NAVY, 1);
    line(ctx, totalsX, totalY - 14, totalsX + totalsW, totalY - 14, NAVY, 1);
    text(ctx, doc.totalLabel, totalsLabelX, totalY + 18, {
      font: font(700, 18),
      fill: NAVY,
      align: startSide,
      maxWidth: 160,
      rtl,
    });
    text(ctx, doc.total, totalsValueX, totalY + 22, {
      font: font(700, 34),
      fill: NAVY,
      align: endSide,
      maxWidth: 270,
    });
  }

  if (doc.box && !doc.notice) {
    const boxW = 520;
    const boxH =
      34 + doc.box.rows.length * 28 + (doc.box.note ? BOX_NOTE_BLOCK : 0) + 20;
    const boxX = boxLeft(MARGIN, boxW);
    const boxStart = rtl ? boxX + boxW - 20 : boxX + 20;
    const boxEnd = rtl ? boxX + 20 : boxX + boxW - 20;
    ctx.save();
    ctx.strokeStyle = BOX;
    ctx.lineWidth = 1;
    rounded(ctx, boxX, settleTop, boxW, boxH, 8);
    ctx.stroke();
    ctx.restore();
    text(ctx, doc.box.heading.toUpperCase(), boxStart, settleTop + 28, {
      font: font(700, labelPx),
      fill: MUTED,
      align: startSide,
      rtl,
    });
    doc.box.rows.forEach((row, index) => {
      const rowY = settleTop + 56 + index * 28;
      text(ctx, row.label, boxStart, rowY, {
        font: font(400, 16),
        fill: MUTED,
        align: startSide,
        maxWidth: 300,
        rtl,
      });
      text(ctx, row.value, boxEnd, rowY, {
        font: font(600, 16),
        fill: INK,
        align: endSide,
        maxWidth: 180,
      });
    });
    if (doc.box.note) {
      const boxRows = doc.box.rows.length;
      ctx.save();
      ctx.font = font(400, 15);
      wrapCanvasText(ctx, doc.box.note, boxW - 40, 2).forEach(
        (value, index) => {
          text(
            ctx,
            value,
            boxStart,
            settleTop + 56 + boxRows * 28 + 22 + index * 20,
            {
              font: font(400, 15),
              fill: MUTED,
              align: startSide,
              maxWidth: boxW - 40,
              rtl,
            },
          );
        },
      );
      ctx.restore();
    }
  }

  // Amount in words, terms and the small footer.
  let nextY = layout.wordsTop;
  if (doc.words) {
    ctx.fillStyle = WASH;
    rounded(ctx, MARGIN, nextY, CONTENT, 64, 6);
    ctx.fill();
    text(
      ctx,
      labels.amountInWords.toUpperCase(),
      rtl ? WIDTH - MARGIN - 18 : MARGIN + 18,
      nextY + 24,
      {
        font: font(700, 12),
        fill: MUTED,
        align: startSide,
        rtl,
      },
    );
    ctx.save();
    ctx.font = font(600, 17);
    wrapCanvasText(ctx, doc.words, CONTENT - 240, 2).forEach((value, index) => {
      text(
        ctx,
        value,
        rtl ? WIDTH - MARGIN - 220 : MARGIN + 220,
        nextY + 24 + index * 22,
        {
          font: font(600, 17),
          fill: INK,
          align: startSide,
          maxWidth: CONTENT - 240,
          rtl,
        },
      );
    });
    ctx.restore();
    nextY += WORDS_BLOCK;
  }

  if (doc.terms) {
    text(ctx, labels.termsHeading.toUpperCase(), edge(MARGIN), nextY + 20, {
      font: font(700, 12),
      fill: MUTED,
      align: startSide,
      rtl,
    });
    ctx.save();
    ctx.font = font(400, 15);
    wrapCanvasText(ctx, doc.terms, CONTENT - 20, 3).forEach((value, index) => {
      text(ctx, value, edge(MARGIN), nextY + 44 + index * 20, {
        font: font(400, 15),
        fill: MUTED,
        align: startSide,
        maxWidth: CONTENT - 20,
        rtl,
      });
    });
    ctx.restore();
  }
  if (doc.note) {
    ctx.save();
    ctx.font = font(400, 15);
    const lines = wrapCanvasText(ctx, doc.note, CONTENT, 3);
    lines.forEach((value, index) => {
      text(
        ctx,
        value,
        edge(MARGIN),
        layout.footerTop - 30 - (lines.length - 1 - index) * 20,
        {
          font: font(400, 15),
          fill: MUTED,
          align: startSide,
          maxWidth: CONTENT,
          rtl,
        },
      );
    });
    ctx.restore();
  }
  line(
    ctx,
    MARGIN,
    layout.footerTop,
    WIDTH - MARGIN,
    layout.footerTop,
    RULE,
    1,
  );
  if (doc.footerNote) {
    text(ctx, doc.footerNote, edge(MARGIN), layout.footerTop + 30, {
      font: font(400, 13),
      fill: MUTED,
      align: startSide,
      maxWidth: 700,
      rtl,
    });
  }
  if (doc.poweredBy) {
    text(ctx, doc.poweredBy, edge(WIDTH - MARGIN), layout.footerTop + 30, {
      font: font(400, 13),
      fill: MUTED,
      align: endSide,
      rtl,
    });
  }
  ctx.restore();
  return { canvas, layout };
}

/** Row-aware page breaks: a table row is never cut between A4 sheets. */
export function pageLineGroups(doc: A4Document): A4Line[][] | null {
  const layout = computeLayout(doc);
  if (layout.height <= A4_HEIGHT || doc.notice || doc.lines.length === 0)
    return null;
  const settleHeight = Math.max(
    doc.box
      ? 34 + doc.box.rows.length * 28 + (doc.box.note ? BOX_NOTE_BLOCK : 0) + 20
      : 0,
    doc.total || doc.totals.length > 0 ? 28 + doc.totals.length * 30 + 64 : 0,
  );
  const bottomHeight =
    (doc.words ? WORDS_BLOCK : 0) +
    (doc.terms ? TERMS_BLOCK : 0) +
    (doc.note ? NOTE_BLOCK : 0);
  // Intermediate pages have no totals/box/footer, so they can use the space
  // the final page needs for settlement and document-level copy. Continuation
  // pages omit the first-page header/meta and start directly at the table.
  const firstCapacity = Math.max(
    1,
    A4_HEIGHT - 78 - (layout.tableTop + 36) - 28 - 26 - 30,
  );
  const continuationCapacity = Math.max(
    1,
    A4_HEIGHT - 78 - (CONTINUED_TABLE_TOP + 36) - 28 - 26 - 30,
  );
  const finalCapacity = Math.max(
    1,
    A4_HEIGHT -
      78 -
      (CONTINUED_TABLE_TOP + 36) -
      28 -
      settleHeight -
      26 -
      bottomHeight -
      30,
  );
  const lines = doc.lines;
  const heights = rowHeights(doc);
  const suffix = new Array<number>(lines.length + 1).fill(0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    suffix[index] = (suffix[index + 1] ?? 0) + (heights[index] ?? 42);
  }
  const groups: A4Line[][] = [];
  let index = 0;
  while (index < lines.length) {
    const capacity = groups.length === 0 ? firstCapacity : continuationCapacity;
    if (groups.length > 0 && (suffix[index] ?? 0) <= finalCapacity) {
      groups.push(lines.slice(index));
      break;
    }
    let end = index;
    let used = 0;
    while (end < lines.length) {
      const height = heights[end] ?? 42;
      if (end > index && used + height > capacity) break;
      // Always leave at least one row for the final page with the totals.
      if (end === lines.length - 1) break;
      used += height;
      end += 1;
      if ((suffix[end] ?? 0) <= finalCapacity) break;
    }
    if (end === index) end = index + 1;
    groups.push(lines.slice(index, end));
    index = end;
  }
  if (groups.length === 1) groups.push([]);
  // A single tall final row (the 20-component bundle worst case) cannot share
  // the settlement page. Keep it as an intermediate page and add a final page
  // for the totals/box/words, so every rendered canvas stays 297 mm tall.
  const last = groups.at(-1);
  if (last && last.length > 0) {
    const lastStart = lines.length - last.length;
    if ((suffix[lastStart] ?? 0) > finalCapacity) groups.push([]);
  }
  return groups.length > 1 ? groups : null;
}

function paintPageNumber(
  ctx: CanvasRenderingContext2D,
  doc: A4Document,
  page: number,
  pages: number,
  footerTop: number,
): void {
  if (!doc.labels.pageOf || pages <= 1) return;
  const rtl = doc.lang === 'ur';
  text(
    ctx,
    doc.labels.pageOf
      .replace('{page}', String(page))
      .replace('{pages}', String(pages)),
    WIDTH / 2,
    footerTop - 10,
    {
      font: canvasFont(doc.lang, 400, 13),
      fill: MUTED,
      align: 'center',
      maxWidth: 700,
      rtl,
    },
  );
}

function pageDocuments(doc: A4Document): A4Document[] {
  const groups = pageLineGroups(doc);
  if (!groups) return [doc];
  const docs: A4Document[] = [];
  let lineStart = 0;
  for (let index = 0; index < groups.length; index += 1) {
    const last = index === groups.length - 1;
    const lines = groups[index] ?? [];
    docs.push({
      ...doc,
      lineStart,
      lines,
      ...(index > 0 ? { continuation: true } : {}),
      ...(last
        ? {}
        : {
            box: undefined,
            totals: [],
            totalLabel: '',
            total: '',
            words: undefined,
            terms: undefined,
            footerNote: undefined,
            poweredBy: undefined,
            note: undefined,
          }),
    });
    lineStart += lines.length;
  }
  return docs;
}

async function streamA4Pages<T>(
  doc: A4Document,
  encodePage: (canvas: HTMLCanvasElement, index: number) => Promise<T>,
): Promise<T[]> {
  await prepareCanvasFonts(doc.lang);
  const identity = a4IdentityLayout(doc);
  const docs = pageDocuments(doc);
  const preparedLogo =
    docs.length > 1 && identity.hasLogo && doc.logo
      ? rasterizeLogoCanvas(doc.logo)
      : null;
  const results: T[] = [];
  try {
    for (let index = 0; index < docs.length; index += 1) {
      const pageDoc = docs[index] as A4Document;
      const { canvas, layout } = await renderA4DocumentWithLayout(pageDoc, 1, {
        fontsReady: true,
        preparedLogo,
        identity,
      });
      try {
        const ctx = canvas.getContext('2d');
        if (ctx)
          paintPageNumber(ctx, doc, index + 1, docs.length, layout.footerTop);
        results.push(await encodePage(canvas, index));
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (index % 4 === 3 && index + 1 < docs.length)
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return results;
  } finally {
    if (preparedLogo) {
      preparedLogo.width = 0;
      preparedLogo.height = 0;
    }
  }
}

/** True multi-page render: long invoices become A4 sheets without cutting rows. */
export async function renderA4Pages(
  doc: A4Document,
): Promise<HTMLCanvasElement[]> {
  await prepareCanvasFonts(doc.lang);
  const identity = a4IdentityLayout(doc);
  const docs = pageDocuments(doc);
  const preparedLogo =
    docs.length > 1 && identity.hasLogo && doc.logo
      ? rasterizeLogoCanvas(doc.logo)
      : null;
  const pages: HTMLCanvasElement[] = [];
  try {
    for (let index = 0; index < docs.length; index += 1) {
      const pageDoc = docs[index] as A4Document;
      const { canvas, layout } = await renderA4DocumentWithLayout(pageDoc, 1, {
        fontsReady: true,
        preparedLogo,
        identity,
      });
      const ctx = canvas.getContext('2d');
      if (ctx)
        paintPageNumber(ctx, doc, index + 1, docs.length, layout.footerTop);
      pages.push(canvas);
    }
    return pages;
  } finally {
    if (preparedLogo) {
      preparedLogo.width = 0;
      preparedLogo.height = 0;
    }
  }
}

export async function a4DocumentPngPages(doc: A4Document): Promise<Blob[]> {
  return streamA4Pages(doc, (canvas) => canvasBlob(canvas, 'image/png'));
}

export async function a4DocumentPdf(doc: A4Document): Promise<Blob> {
  const jpegs: PdfJpegPage[] = await streamA4Pages(doc, async (canvas) => {
    const blob = await canvasBlob(canvas, 'image/jpeg', 0.92);
    return {
      jpeg: new Uint8Array(await blob.arrayBuffer()),
      width: canvas.width,
      height: canvas.height,
    };
  });
  return jpegPagesToPdfBlob(jpegs, 210);
}

/**
 * Build an A4 PDF from already-rendered preview PNG pages instead of drawing the
 * document again when the user shares it (L5). The pixels are the same preview the
 * user already saw; only the image container changes from PNG to JPEG.
 */
export async function imagePagesToPdfBlob(
  pages: readonly Blob[],
  widthMm = 210,
): Promise<Blob> {
  const jpegs: PdfJpegPage[] = [];
  for (const page of pages) {
    const bitmap = await createImageBitmap(page);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas unavailable');
      ctx.fillStyle = CANVAS.paper;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0);
      const blob = await canvasBlob(canvas, 'image/jpeg', 0.92);
      jpegs.push({
        jpeg: new Uint8Array(await blob.arrayBuffer()),
        width: canvas.width,
        height: canvas.height,
      });
    } finally {
      bitmap.close();
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  return jpegPagesToPdfBlob(jpegs, widthMm);
}

function a4ImageSrc(url: string): string {
  if (
    !/^blob:/u.test(url) &&
    !/^data:image\/(?:png|jpeg|webp);base64,/iu.test(url)
  )
    throw new Error('unsafe A4 image URL');
  return url
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Hidden-iframe pages for the browser/OS print dialog. */
export function a4PrintHtml(pngUrls: readonly string[]): string {
  const pages = pngUrls
    .map(
      (url, index) =>
        `<img class="page${index === pngUrls.length - 1 ? ' last' : ''}" src="${a4ImageSrc(url)}" alt="">`,
    )
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 0 }
html, body { margin: 0; padding: 0; background: white }
.page { display: block; width: 210mm; height: 297mm; object-fit: contain; break-after: page; page-break-after: always; }
.page.last { break-after: auto; page-break-after: auto; }
</style></head><body>${pages}</body></html>`;
}
