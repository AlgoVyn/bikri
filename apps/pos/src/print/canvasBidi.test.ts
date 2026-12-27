import { describe, expect, it } from 'vitest';
import {
  bidiText,
  fitText,
  hasRtlScript,
  isolateLtrRuns,
} from './canvasText.ts';

const LRI = '\u2066';
const PDI = '\u2069';

function fakeCtx(charWidth = 10): CanvasRenderingContext2D {
  return {
    measureText: (value: unknown) => ({
      width: String(value).length * charWidth,
    }),
  } as unknown as CanvasRenderingContext2D;
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('hasRtlScript', () => {
  it('detects Arabic-script text only', () => {
    expect(hasRtlScript('بل')).toBe(true);
    expect(hasRtlScript('فون: +92 300 1234567')).toBe(true);
    expect(hasRtlScript('+923001234567')).toBe(false);
    expect(hasRtlScript('12-A Gulberg III, Lahore')).toBe(false);
    expect(hasRtlScript('08-12-2026 02:43')).toBe(false);
    expect(hasRtlScript('Rs 1,200')).toBe(false);
    expect(hasRtlScript('')).toBe(false);
  });
});

describe('isolateLtrRuns', () => {
  it('returns pure-Latin and pure-Urdu strings unchanged', () => {
    expect(isolateLtrRuns('+923001234567')).toBe('+923001234567');
    expect(isolateLtrRuns('01-10-2026')).toBe('01-10-2026');
    expect(isolateLtrRuns('بل')).toBe('بل');
  });

  it('isolates an international phone number after an Urdu label', () => {
    expect(isolateLtrRuns('فون: +92 300 1234567')).toBe(
      `فون: ${LRI}+92 300 1234567${PDI}`,
    );
  });

  it('treats a date and a time as one run when they are space separated', () => {
    expect(isolateLtrRuns('بل 08-12-2026 02:43')).toBe(
      `بل ${LRI}08-12-2026 02:43${PDI}`,
    );
  });

  it('keeps trailing spaces and punctuation outside the isolate', () => {
    expect(isolateLtrRuns('رقم Rs 1,200.')).toBe(`رقم ${LRI}Rs 1,200${PDI}.`);
    expect(isolateLtrRuns('رقم Rs 1,200 ')).toBe(`رقم ${LRI}Rs 1,200${PDI} `);
  });

  it('does not isolate a bare run of punctuation', () => {
    expect(isolateLtrRuns('جمع -')).toBe('جمع -');
  });

  it('keeps unmatched parentheses outside isolates and preserves percent signs (PRT-M3)', () => {
    expect(isolateLtrRuns('وارنٹی: Samsung A15 - 365 دن (27-10-2027 تک)')).toBe(
      `وارنٹی: ${LRI}Samsung A15 - 365${PDI} دن (${LRI}27-10-2027${PDI} تک)`,
    );
    expect(isolateLtrRuns('ذیلی کل (2 چیزیں)')).toBe(
      `ذیلی کل (${LRI}2${PDI} چیزیں)`,
    );
    expect(isolateLtrRuns('فون: (042) 35761234')).toBe(
      `فون: ${LRI}(042) 35761234${PDI}`,
    );
    expect(isolateLtrRuns('شامل سیلز ٹیکس 17%:')).toBe(
      `شامل سیلز ٹیکس ${LRI}17%${PDI}:`,
    );
    expect(isolateLtrRuns('سیلز ٹیکس 17%')).toBe(`سیلز ٹیکس ${LRI}17%${PDI}`);
    expect(isolateLtrRuns('وارنٹی (تک 27-10-2027)')).toBe(
      `وارنٹی (تک ${LRI}27-10-2027${PDI})`,
    );
  });
});

describe('bidiText', () => {
  it('lays out an all-Latin document value LTR in the Latin face', () => {
    expect(bidiText('Rs 43,000', false)).toEqual({
      text: 'Rs 43,000',
      direction: 'ltr',
      latin: true,
    });
  });

  it('lays out a pure-Latin value inside an Urdu paragraph LTR', () => {
    expect(bidiText('+923001234567', true)).toEqual({
      text: '+923001234567',
      direction: 'ltr',
      latin: true,
    });
    expect(bidiText('12-A Gulberg III, Lahore', true)).toEqual({
      text: '12-A Gulberg III, Lahore',
      direction: 'ltr',
      latin: true,
    });
  });

  it('keeps mixed Urdu/Latin values RTL with isolated Latin runs', () => {
    expect(bidiText('فون: +92 300 1234567', true)).toEqual({
      text: `فون: ${LRI}+92 300 1234567${PDI}`,
      direction: 'rtl',
      latin: false,
    });
  });

  it('returns pure Urdu unchanged in an Urdu document', () => {
    expect(bidiText('کل', true)).toEqual({
      text: 'کل',
      direction: 'rtl',
      latin: false,
    });
  });
});

describe('fitText with isolates', () => {
  it('never leaves an LRI without its PDI before the ellipsis', () => {
    const ctx = fakeCtx(10);
    const text = `${LRI}+923001234567`;
    const out = fitText(ctx, text, 60);
    expect(out.endsWith('…')).toBe(true);
    expect(count(out, LRI)).toBe(count(out, PDI));
  });

  it('truncates plain text as before', () => {
    const ctx = fakeCtx(10);
    expect(fitText(ctx, 'Galaxy A15', 40)).toBe('Gal…');
    expect(fitText(ctx, 'Earbuds', 200)).toBe('Earbuds');
  });
});
