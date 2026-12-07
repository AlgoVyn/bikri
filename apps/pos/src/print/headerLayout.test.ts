import { describe, expect, it } from 'vitest';
import { logoOnlyHeader } from './headerLayout.ts';

describe('logoOnlyHeader', () => {
  const wide = { width: 480, height: 140 };
  const square = { width: 480, height: 480 };

  it('handles every logo/name combination', () => {
    expect(logoOnlyHeader(wide, true, true).logoOnly).toBe(false);
    expect(logoOnlyHeader(wide, false, false).logoOnly).toBe(false);
    expect(logoOnlyHeader(wide, true, false).logoOnly).toBe(true);
    expect(logoOnlyHeader(null, true, false).logoOnly).toBe(false);
  });

  it('keeps a wide logo compact and moves the contact block under it', () => {
    const header = logoOnlyHeader(wide, true, false);
    expect(header.logoWidth).toBe(320);
    expect(header.logoHeight).toBe(93);
    expect(header.addressY).toBe(161);
    expect(header.contactY).toBe(187);
    expect(header.shift).toBe(25);
  });

  it('gives a square logo a reasonable square mark without a large gap', () => {
    const header = logoOnlyHeader(square, true, false);
    expect(header.logoWidth).toBe(120);
    expect(header.logoHeight).toBe(120);
    expect(header.addressY).toBe(188);
    expect(header.shift).toBe(52);
  });

  it('does not move the header for a small logo', () => {
    const header = logoOnlyHeader({ width: 100, height: 40 }, true, false);
    expect(header.logoWidth).toBe(100);
    expect(header.logoHeight).toBe(40);
    expect(header.addressY).toBe(108);
    expect(header.shift).toBe(0);
  });

  it('ignores non-positive or non-finite logo dimensions', () => {
    for (const bad of [
      { width: 0, height: 100 },
      { width: 100, height: 0 },
      { width: -10, height: 100 },
      { width: Number.NaN, height: 100 },
    ]) {
      expect(logoOnlyHeader(bad, true, false)).toEqual({
        logoOnly: false,
        shift: 0,
        logoY: 64,
        logoWidth: 0,
        logoHeight: 0,
        addressY: 0,
        contactY: 0,
        ruleY: 190,
      });
    }
  });
});
