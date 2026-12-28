import { mulDivRound } from '@bikri/core';
import {
  type Block,
  columnHeaderCells,
  columnWidths,
  formatColumnHeader,
  formatReceiptMoney,
  formatReceiptNumber,
  formatReceiptPhone,
  formatTaxRate,
  itemLayoutFor,
  lineNeedsRtl,
  POWERED_BY,
  PROPORTIONAL_DOUBLE_HEIGHT_SCALE,
  receiptFontScale,
  receiptLabelsFor,
  receiptTextLines,
  shopNameSize,
} from '@bikri/printer';
import { useTranslation } from 'react-i18next';
import { resolveReceiptLanguage } from '../data/printerConfig.ts';
import { DEFAULT_TAX_LABEL, shopTaxLabel } from '../lib/taxLabel.ts';

export type PreviewShop = {
  name: string;
  address: string;
  phone: string;
  header: string;
  footer: string;
  tax_rate_bp: number;
  inclusive: boolean;
  tax_label?: string;
  receipt_language?: string;
  show_shop_name_on_receipt?: boolean;
  show_logo_on_receipt?: boolean;
  show_bundle_items?: boolean;
  show_you_saved?: boolean;
  print_warranty?: boolean;
};

const SAMPLE_PRICE = 4_200_000;
const SAMPLE_SAVED = 200_000;
const SAMPLE_WARRANTY = {
  name: 'Starter Pack',
  days: '365',
  date: '27-10-2027',
};

/**
 * Sample receipt for the wizard and Settings → Receipt (screens/01 step 3). The
 * bundle sample shows the effect of `show_bundle_items` on customer documents.
 */
export function previewBlocks(
  shop: PreviewShop,
  uiLanguage = 'en',
  itemLayout: 'columns' | 'stacked' = 'columns',
  charsPerLine = 48,
): Block[] {
  const receiptLanguage = resolveReceiptLanguage(
    shop.receipt_language,
    uiLanguage,
  );
  const labels = receiptLabelsFor(receiptLanguage);
  const taxLabel = shopTaxLabel(
    shop.tax_label?.trim(),
    receiptLanguage === 'ur' ? 'سیلز ٹیکس' : DEFAULT_TAX_LABEL,
  );
  const tax =
    shop.tax_rate_bp > 0 && !shop.inclusive
      ? mulDivRound(SAMPLE_PRICE, shop.tax_rate_bp, 10_000)
      : 0;
  const blocks: Block[] =
    shop.show_logo_on_receipt !== false ? [{ t: 'logo' }] : [];
  const shopName = shop.name.trim();
  if (shop.show_shop_name_on_receipt !== false && shopName)
    blocks.push({
      t: 'text',
      text: shopName.toUpperCase(),
      align: 'center',
      bold: true,
      size: shopNameSize(shopName, charsPerLine),
    });
  if (shop.address.trim())
    blocks.push({ t: 'text', text: shop.address.trim(), align: 'center' });
  if (shop.phone)
    blocks.push({
      t: 'text',
      text: `${labels.telPrefix} ${formatReceiptPhone(shop.phone)}`,
      align: 'center',
    });
  for (const line of shop.header.split('\n').filter((l) => l.trim())) {
    blocks.push({ t: 'text', text: line.trim(), align: 'center' });
  }
  blocks.push({ t: 'rule', char: '-' });
  if (itemLayout === 'columns') {
    blocks.push({
      t: 'text',
      text: formatColumnHeader(labels, charsPerLine),
      nowrap: true,
      cells: columnHeaderCells(labels),
      bold: true,
    });
  } else {
    blocks.push({
      t: 'pair',
      left: labels.item,
      right: labels.amount,
      bold: true,
    });
  }
  blocks.push({ t: 'rule', char: '-' });
  const showBundleItems = shop.show_bundle_items !== false;
  blocks.push({
    t: 'item',
    name: 'Starter Pack',
    qty: '1',
    price: formatReceiptNumber(SAMPLE_PRICE, 'intl'),
    amount:
      itemLayout === 'stacked'
        ? formatReceiptMoney(SAMPLE_PRICE)
        : formatReceiptNumber(SAMPLE_PRICE, 'intl'),
    breakdown: `    1 x ${formatReceiptNumber(SAMPLE_PRICE, 'intl')}`,
    bold: showBundleItems,
  });
  if (showBundleItems) {
    if (itemLayout === 'stacked') {
      blocks.push({
        t: 'item',
        name: '  Samsung A15 4/128 x 1',
        qty: '',
        amount: '',
        breakdown: '',
      });
    } else {
      blocks.push({
        t: 'item',
        name: '  Samsung A15 4/128',
        qty: '1',
        price: '',
        amount: '',
        spanPrice: true,
      });
    }
  }
  blocks.push(
    { t: 'rule', char: '-' },
    {
      t: 'pair',
      left:
        itemLayout === 'stacked'
          ? labels.subtotalCount.replace('{n}', '1')
          : labels.subtotalItem.replace('{n}', '1'),
      right: formatReceiptMoney(SAMPLE_PRICE),
    },
  );
  if (tax > 0)
    blocks.push({
      t: 'pair',
      left: labels.salesTax
        .replace('{label}', taxLabel)
        .replace('{rate}', formatTaxRate(shop.tax_rate_bp)),
      right: formatReceiptMoney(tax),
    });
  blocks.push(
    { t: 'rule', char: '=' },
    {
      t: 'pair',
      left: labels.total,
      right: formatReceiptMoney(SAMPLE_PRICE + tax),
      bold: true,
      size: 'double-height',
    },
  );
  if (shop.tax_rate_bp > 0 && shop.inclusive) {
    const inside =
      SAMPLE_PRICE -
      mulDivRound(SAMPLE_PRICE, 10_000, 10_000 + shop.tax_rate_bp);
    blocks.push({
      t: 'pair',
      left: labels.includesTax
        .replace('{label}', taxLabel)
        .replace('{rate}', formatTaxRate(shop.tax_rate_bp)),
      right: formatReceiptMoney(inside),
    });
  }
  blocks.push({ t: 'rule', char: '=' });
  if (shop.show_you_saved === true) {
    blocks.push({
      t: 'pair',
      left: labels.youSaved,
      right: formatReceiptMoney(SAMPLE_SAVED),
    });
  }
  const showWarranty = shop.print_warranty !== false;
  if (showWarranty) {
    blocks.push(
      { t: 'rule', char: '-' },
      {
        t: 'text',
        text: labels.warrantyMany
          .replace('{name}', SAMPLE_WARRANTY.name)
          .replace('{days}', SAMPLE_WARRANTY.days)
          .replace('{date}', SAMPLE_WARRANTY.date),
      },
      { t: 'rule', char: '-' },
    );
  }
  for (const line of shop.footer.split('\n').filter((l) => l.trim())) {
    blocks.push({ t: 'text', text: line.trim(), align: 'center' });
  }
  blocks.push({ t: 'text', text: POWERED_BY, align: 'center', size: 'small' });
  return blocks;
}

export function ReceiptPreview({
  shop,
  logoUrl,
  paperMm = 80,
  charsPerLine,
}: {
  shop: PreviewShop;
  logoUrl: string | null;
  paperMm?: 58 | 80;
  /** Printer's current line width; defaults to the paper's full width. */
  charsPerLine?: number;
}) {
  const { t, i18n } = useTranslation();
  const chars = charsPerLine ?? (paperMm === 58 ? 32 : 48);
  const showLogo = shop.show_logo_on_receipt !== false;
  const itemLayout = itemLayoutFor(chars, paperMm);
  const widths = columnWidths(Math.max(24, chars));
  const gridColumns = `minmax(0,1fr) ${widths.price}ch ${widths.qty}ch ${widths.amount}ch`;
  const largeFont = receiptFontScale(chars) > 1;
  const lines = receiptTextLines(
    previewBlocks(shop, i18n.language, itemLayout, chars),
    {
      charsPerLine: chars,
      itemLayout,
      proportional: true,
    },
  );
  return (
    <figure
      className="mx-auto w-fit max-w-full rounded-card border border-divider bg-white p-3 text-black"
      data-testid="receipt-preview-card"
      dir="ltr"
    >
      {/* The paper stays white in dark mode, so its caption uses the fixed navy token. */}
      <figcaption className="mb-2 text-small text-brand-navy">
        {t('setup.preview')}
      </figcaption>
      {/* The paper width comes from the receipt character grid, never from the
          logo's intrinsic 576 px bitmap: that used to double the card and push
          the logo out of centre. The colour bitmap already contains the
          printer's 40%-wide centred logo, so it is drawn at the paper width. */}
      <div
        className={`mx-auto max-w-full font-sans font-medium text-receipt tabular-nums ${largeFont ? 'text-receipt-large' : ''}`}
        style={{ width: `${chars}ch` }}
      >
        {showLogo && logoUrl ? (
          <img
            src={logoUrl}
            alt={t('setup.logo_preview')}
            className="mx-auto mb-1 block w-full"
          />
        ) : null}
        <div
          data-testid="receipt-preview"
          className="overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {lines.map((line, index) =>
            line.rule !== undefined ? (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: rendered receipt rows have no id
                key={index}
                aria-hidden="true"
                className={`my-1 border-black ${line.rule === '=' ? 'border-t-2' : 'border-t'}`}
              />
            ) : (
              <div
                // The receipt lines are stable and style-only; index is the only key.
                // biome-ignore lint/suspicious/noArrayIndexKey: rendered receipt rows have no id
                key={index}
                className={`whitespace-pre ${line.bold ? 'font-bold' : ''}`}
                style={{
                  textAlign: line.align,
                  fontSize:
                    line.size === 'small'
                      ? '0.75em'
                      : line.size === 'double'
                        ? '2em'
                        : line.size === 'double-height'
                          ? `${PROPORTIONAL_DOUBLE_HEIGHT_SCALE}em`
                          : undefined,
                }}
                dir={
                  !line.cells?.length && lineNeedsRtl(line.text ?? '')
                    ? 'rtl'
                    : undefined
                }
              >
                {line.cells && line.cells.length > 0 ? (
                  <span
                    className={
                      line.cells.length > 2
                        ? 'grid gap-1'
                        : 'flex justify-between gap-2'
                    }
                    style={
                      line.cells.length > 2
                        ? { gridTemplateColumns: gridColumns }
                        : undefined
                    }
                  >
                    {line.cells.map((cell, cellIndex) => (
                      <span
                        // biome-ignore lint/suspicious/noArrayIndexKey: receipt cells have no id
                        key={cellIndex}
                        dir="auto"
                        style={
                          cell.span !== undefined
                            ? { gridColumn: `span ${cell.span}` }
                            : undefined
                        }
                        className={
                          cell.align === 'end' ? 'text-right' : 'text-left'
                        }
                      >
                        {cell.text}
                      </span>
                    ))}
                  </span>
                ) : (
                  line.text || '\u00a0'
                )}
              </div>
            ),
          )}
        </div>
      </div>
    </figure>
  );
}
