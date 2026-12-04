import { describe, expect, it } from 'vitest';
import { amountInWords } from './amountWords.ts';

describe('amountInWords', () => {
  it('uses Pakistani lakh/crore grouping in English', () => {
    expect(amountInWords(15_340_000)).toBe(
      'Rupees one lakh fifty-three thousand four hundred only',
    );
    expect(amountInWords(12_450_000)).toBe(
      'Rupees one lakh twenty-four thousand five hundred only',
    );
    expect(amountInWords(1_00_00_000_00)).toBe('Rupees one crore only');
    expect(amountInWords(0)).toBe('Rupees zero only');
  });

  it('includes paisa and a negative sign', () => {
    expect(amountInWords(15_340_050)).toBe(
      'Rupees one lakh fifty-three thousand four hundred and fifty paisa only',
    );
    expect(amountInWords(-50_000)).toBe('Minus Rupees five hundred only');
  });

  it('uses the Urdu number words and rupee/paisa nouns', () => {
    expect(amountInWords(15_340_000, 'ur')).toBe(
      'ایک لاکھ ترپن ہزار چار سو روپے صرف',
    );
    expect(amountInWords(15_340_050, 'ur')).toBe(
      'ایک لاکھ ترپن ہزار چار سو روپے اور پچاس پیسے صرف',
    );
    expect(amountInWords(2_100, 'ur')).toBe('اکیس روپے صرف');
    expect(amountInWords(10_000, 'ur')).toBe('ایک سو روپے صرف');
    expect(amountInWords(110_000, 'ur')).toBe('ایک ہزار ایک سو روپے صرف');
    expect(amountInWords(115_000, 'ur')).toBe('ایک ہزار ایک سو پچاس روپے صرف');
    expect(amountInWords(10_010_000, 'ur')).toBe('ایک لاکھ ایک سو روپے صرف');
  });

  it('rejects unsafe integers', () => {
    expect(() => amountInWords(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(() => amountInWords(1.5)).toThrow();
  });
});
