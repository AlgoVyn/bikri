/** Receipt layout and ESC/POS encoder (T-019). Transports are T-020. */
export const packageName = '@bikri/printer';

export { hasRtlScript, isolateLtrRuns } from './bidi.ts';
export { type EncodeOptions, encodeEscPos, qrModuleSizeFor } from './escpos.ts';
export {
  calendarDaysBetween,
  fill,
  formatIsoDate,
  formatItemCount,
  formatReceiptDate,
  formatReceiptMoney,
  formatReceiptNumber,
  formatReceiptPhone,
  formatTaxRate,
} from './format.ts';
export {
  fitPageCss,
  type HtmlOptions,
  renderReceiptHtml,
} from './html.ts';
export {
  BarcodeError,
  encodeCode128,
} from './labels/code128.ts';
export {
  a4Slots,
  barcodeLabelSvg,
  LABEL_SIZES,
  type LabelCode,
  LabelError,
  type LabelSize,
  type LabelSizeId,
  moduleMm,
  type RenderDpi,
} from './labels/layout.ts';
export {
  columnHeaderCells,
  columnWidths,
  formatColumnHeader,
  formatItemLines,
  formatPair,
  hasNonAscii,
  type ItemFields,
  type ItemLayout,
  itemLayoutFor,
  type LaidCommand,
  type LaidText,
  type LayoutOptions,
  layOut,
  lineNeedsRtl,
  PAPER_PRESETS,
  type PaperMm,
  type PaperPreset,
  PROPORTIONAL_DOUBLE_HEIGHT_SCALE,
  PROPORTIONAL_WIDTH_FACTOR,
  paperRuler,
  RECEIPT_FONT_WIDTH_FACTOR,
  RECEIPT_LARGE_FONT_MIN_COLUMNS,
  RECEIPT_LARGE_FONT_WIDTH_FACTOR,
  RECEIPT_LINE_HEIGHT,
  RECEIPT_RTL_LINE_HEIGHT,
  type ResolvedPaper,
  receiptFontScale,
  receiptFontWidthFactor,
  receiptTextLines,
  renderReceiptText,
  resolvePaper,
  textColumns,
  wrapText,
} from './layout.ts';
export {
  centerOnWidth,
  encodeGsV0,
  fitRasterToDots,
  type PackedBitmap,
  packMono,
  prepareLogo,
  prepareLogoColor,
  scaleToFit,
  scaleToFitColor,
  solidRule,
} from './raster.ts';
export {
  type A4Labels,
  a4LabelsFor,
  englishA4Labels,
  urduA4Labels,
} from './templates/a4Labels.ts';
export {
  POWERED_BY,
  shopNameSize,
  type TemplateSettings,
} from './templates/common.ts';
export {
  buildDayClose,
  englishDayCloseLabels,
} from './templates/dayClose.ts';
export {
  englishReceiptLabels,
  receiptLabelsFor,
  resolveLabels,
  urduDayCloseLabels,
  urduReceiptLabels,
  urduSupplierReturnLabels,
} from './templates/labels.ts';
export {
  buildQuotationReceipt,
  type QuotationReceiptInput,
} from './templates/quotation.ts';
export { buildRefundReceipt } from './templates/refund.ts';
export { buildSaleReceipt, type SaleReceiptInput } from './templates/sale.ts';
export { buildSupplierReturn } from './templates/supplierReturn.ts';
export { buildTestPrint, type TestPrintInput } from './templates/testPrint.ts';
export type {
  DayCloseLabels,
  DayCloseReceipt,
  ReceiptLabels,
  ReceiptLine,
  ReceiptPayment,
  ReceiptSale,
  ReceiptShop,
  RefundLine,
  RefundReceipt,
  SupplierReturnLabels,
  SupplierReturnReceipt,
  VoidReceipt,
} from './templates/types.ts';
export { buildVoidNotice } from './templates/void.ts';
export type {
  Align,
  Block,
  CutMode,
  LaidCell,
  RasterFormat,
  RasterRenderer,
  RasterSource,
  ReceiptLanguage,
  RenderLineOptions,
  TextSize,
} from './types.ts';
