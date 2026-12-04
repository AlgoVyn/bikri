/**
 * Amounts in words for printed documents (A4 invoice/quote). Pakistani numbering:
 * crore, lakh, thousand. Paisa is included when non-zero. Pure, integer paisa only.
 */

const EN_ONES = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
] as const;

const EN_TENS = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
] as const;

const UR_ONES = [
  'صفر',
  'ایک',
  'دو',
  'تین',
  'چار',
  'پانچ',
  'چھ',
  'سات',
  'آٹھ',
  'نو',
  'دس',
  'گیارہ',
  'بارہ',
  'تیرہ',
  'چودہ',
  'پندرہ',
  'سولہ',
  'سترہ',
  'اٹھارہ',
  'انیس',
  'بیس',
] as const;

/** 21–99 are irregular in Urdu, so they are listed instead of composed. */
const UR_TENS_AND_UNITS = [
  '',
  'اکیس',
  'بائیس',
  'تئیس',
  'چوبیس',
  'پچیس',
  'چھبیس',
  'ستائیس',
  'اٹھائیس',
  'انتیس',
  'تیس',
  'اکتیس',
  'بتیس',
  'تینتیس',
  'چونتیس',
  'پینتیس',
  'چھتیس',
  'سینتیس',
  'اڑتیس',
  'انتالیس',
  'چالیس',
  'اکتالیس',
  'بیالیس',
  'تینتالیس',
  'چوالیس',
  'پینتالیس',
  'چھیالیس',
  'سینتالیس',
  'اڑتالیس',
  'انچاس',
  'پچاس',
  'اکاون',
  'باون',
  'ترپن',
  'چون',
  'پچپن',
  'چھپن',
  'ستاون',
  'اٹھاون',
  'انسٹھ',
  'ساٹھ',
  'اکسٹھ',
  'باسٹھ',
  'ترسٹھ',
  'چونسٹھ',
  'پینسٹھ',
  'چھیاسٹھ',
  'سڑسٹھ',
  'اڑسٹھ',
  'انہتر',
  'ستر',
  'اکہتر',
  'بہتر',
  'تہتر',
  'چوہتر',
  'پچہتر',
  'چھہتر',
  'ستتر',
  'اٹھہتر',
  'اناسی',
  'اسی',
  'اکیاسی',
  'بیاسی',
  'تراسی',
  'چوراسی',
  'پچاسی',
  'چھیاسی',
  'ستاسی',
  'اٹھاسی',
  'نواسی',
  'نوے',
  'اکیانوے',
  'بانوے',
  'ترانوے',
  'چورانوے',
  'پچانوے',
  'چھیانوے',
  'ستانوے',
  'اٹھانوے',
  'ننانوے',
] as const;

function enBelow100(value: number): string {
  if (value < 20) return EN_ONES[value] ?? '';
  const tens = Math.floor(value / 10);
  const ones = value % 10;
  return `${EN_TENS[tens] ?? ''}${ones === 0 ? '' : `-${EN_ONES[ones]}`}`;
}

function enBelow1000(value: number): string {
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  const parts: string[] = [];
  if (hundreds > 0) parts.push(`${EN_ONES[hundreds]} hundred`);
  if (rest > 0) parts.push(enBelow100(rest));
  return parts.join(' ');
}

function enWords(value: number): string {
  if (value === 0) return 'zero';
  const parts: string[] = [];
  const crore = Math.floor(value / 10_000_000);
  let rest = value % 10_000_000;
  if (crore > 0) parts.push(`${enWords(crore)} crore`);
  const lakh = Math.floor(rest / 100_000);
  rest %= 100_000;
  if (lakh > 0) parts.push(`${enBelow100(lakh)} lakh`);
  const thousand = Math.floor(rest / 1000);
  rest %= 1000;
  if (thousand > 0) parts.push(`${enBelow100(thousand)} thousand`);
  if (rest > 0) parts.push(enBelow1000(rest));
  return parts.join(' ');
}

function urBelow100(value: number): string {
  if (value <= 20) return UR_ONES[value] ?? '';
  return UR_TENS_AND_UNITS[value - 20] ?? '';
}

function urBelow1000(value: number): string {
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  const parts: string[] = [];
  if (hundreds > 0)
    parts.push(hundreds === 1 ? 'سو' : `${urBelow100(hundreds)} سو`);
  if (rest > 0) parts.push(urBelow100(rest));
  return parts.join(' ');
}

function urWords(value: number): string {
  if (value === 0) return 'صفر';
  const parts: string[] = [];
  const crore = Math.floor(value / 10_000_000);
  let rest = value % 10_000_000;
  if (crore > 0) parts.push(`${urWords(crore)} کروڑ`);
  const lakh = Math.floor(rest / 100_000);
  rest %= 100_000;
  if (lakh > 0) parts.push(`${urBelow100(lakh)} لاکھ`);
  const thousand = Math.floor(rest / 1000);
  rest %= 1000;
  if (thousand > 0) parts.push(`${urBelow100(thousand)} ہزار`);
  if (rest > 0) parts.push(urBelow1000(rest));
  return parts.join(' ');
}

export type AmountWordsLanguage = 'en' | 'ur';

/**
 * `amountInWords(15_340_000)` → `Rupees one lakh fifty-three thousand four hundred only`
 * `amountInWords(15_340_050, 'ur')` → `ایک لاکھ ترپن ہزار چار سو روپے اور پچاس پیسے صرف`
 */
export function amountInWords(
  paisa: number,
  lang: AmountWordsLanguage = 'en',
): string {
  if (!Number.isSafeInteger(paisa))
    throw new Error('amountInWords expects safe integer paisa');
  const negative = paisa < 0;
  const absolute = Math.abs(paisa);
  const rupees = Math.floor(absolute / 100);
  const paise = absolute % 100;
  if (lang === 'ur') {
    const parts = [`${urWords(rupees)} روپے`];
    if (paise > 0) parts.push(`اور ${urBelow100(paise)} پیسے`);
    parts.push('صرف');
    return `${negative ? 'منفی ' : ''}${parts.join(' ')}`;
  }
  const parts = [`Rupees ${enWords(rupees)}`];
  if (paise > 0) parts.push(`and ${enBelow100(paise)} paisa`);
  parts.push('only');
  return `${negative ? 'Minus ' : ''}${parts.join(' ')}`;
}
