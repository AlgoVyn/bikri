import { englishReceiptLabels, urduReceiptLabels } from './labels.ts';
import type { ReceiptLabels } from './types.ts';

/** Labels that only the A4 office document uses (sale, quote, refund, void). */
export type A4Labels = ReceiptLabels & {
  invoiceTitle: string;
  billedTo: string;
  invoiceDetails: string;
  details: string;
  payment: string;
  amountInWords: string;
  termsHeading: string;
  pageOf: string;
  branch: string;
  device: string;
  subtotal: string;
  itemDiscount: string;
  billDiscount: string;
  paidNow: string;
  balanceDue: string;
  totalDue: string;
  rate: string;
  line: string;
  invoiceTerms: string;
  warrantyUntil: string;
  documentNote: string;
  taxInvoice: string;
  supplierReturnTitle: string;
  supplier: string;
  delivery: string;
  deliverySlipTitle: string;
  supplierReturnTotal: string;
  moneyReceived: string;
  youOweNow: string;
  advanceWithSupplier: string;
  otherCharges: string;
  returnsHeading: string;
  returnedQty: string;
};

export const englishA4Labels: A4Labels = {
  // English A4 wording matches the thermal receipt: credit is "Credit (on
  // ledger)", never "Udhaar", when the shop is in English mode.
  ...englishReceiptLabels,
  invoiceTitle: 'INVOICE',
  billedTo: 'Billed to',
  invoiceDetails: 'Invoice details',
  details: 'Details',
  payment: 'Payment',
  amountInWords: 'Amount in words',
  termsHeading: 'Terms',
  pageOf: 'Page {page} of {pages}',
  branch: 'Branch',
  device: 'Device',
  subtotal: 'Subtotal',
  itemDiscount: 'Item discount',
  billDiscount: 'Bill discount',
  paidNow: 'Paid now',
  balanceDue: 'Balance due',
  totalDue: 'Total due',
  rate: 'Rate',
  line: 'Line',
  invoiceTerms:
    'Warranty claims require this invoice. Returns within 7 days in original packaging.',
  warrantyUntil: 'Warranty until {date}',
  documentNote: 'This is a computer-generated document.',
  taxInvoice: 'SALES TAX INVOICE',
  supplierReturnTitle: 'RETURN TO SUPPLIER',
  supplier: 'Supplier',
  delivery: 'Delivery',
  deliverySlipTitle: 'DELIVERY SLIP',
  supplierReturnTotal: 'Total credit',
  moneyReceived: 'Money received',
  youOweNow: 'You owe now',
  advanceWithSupplier: 'Advance with supplier',
  otherCharges: 'Other charges',
  returnsHeading: 'Returns',
  returnedQty: 'Returned',
};

export const urduA4Labels: A4Labels = {
  ...urduReceiptLabels,
  invoiceTitle: 'انوائس',
  billedTo: 'خریدار',
  invoiceDetails: 'بل کی تفصیل',
  details: 'تفصیلات',
  payment: 'ادائیگی',
  amountInWords: 'رقم بالفاظ',
  termsHeading: 'شرائط',
  pageOf: 'صفحہ {page} از {pages}',
  branch: 'برانچ',
  device: 'ڈیوائس',
  subtotal: 'ذیلی کل',
  itemDiscount: 'اشیاء پر رعایت',
  billDiscount: 'بل پر رعایت',
  paidNow: 'اب ادا شدہ',
  balanceDue: 'باقی رقم',
  totalDue: 'کل واجب الادا',
  rate: 'ریٹ',
  line: 'سطر',
  invoiceTerms:
    'وارنٹی کے دعوے کے لیے یہ بل لازمی ہے۔ واپسی 7 دن کے اندر اصل پیکنگ میں۔',
  warrantyUntil: 'وارنٹی {date} تک',
  documentNote: 'یہ کمپیوٹر سے تیار کردہ دستاویز ہے۔',
  taxInvoice: 'سیلز ٹیکس انوائس',
  supplierReturnTitle: 'سپلائر کو واپسی',
  supplier: 'سپلائر',
  delivery: 'ڈیلیوری',
  deliverySlipTitle: 'ڈیلیوری سلپ',
  supplierReturnTotal: 'کل کریڈٹ',
  moneyReceived: 'موصول رقم',
  youOweNow: 'اب آپ کے واجب الادا',
  advanceWithSupplier: 'سپلائر کے پاس پیشگی',
  otherCharges: 'دیگر اخراجات',
  returnsHeading: 'واپسیاں',
  returnedQty: 'واپس شدہ',
};

export function a4LabelsFor(language: string | null | undefined): A4Labels {
  return language === 'ur' ? urduA4Labels : englishA4Labels;
}
