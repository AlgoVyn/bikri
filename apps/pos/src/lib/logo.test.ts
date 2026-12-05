import { describe, expect, it } from 'vitest';
import { cropArea } from './logo.ts';

describe('cropArea', () => {
  it('uses the whole image by default', () => {
    expect(cropArea(undefined, 480, 140)).toEqual({
      x: 0,
      y: 0,
      width: 480,
      height: 140,
    });
  });

  it('clamps the selected area to the source image', () => {
    expect(
      cropArea({ x: -10, y: 20, width: 999, height: 999 }, 480, 140),
    ).toEqual({
      x: 0,
      y: 20,
      width: 480,
      height: 120,
    });
  });

  it('rejects non-finite or empty areas', () => {
    expect(cropArea({ x: 0, y: 0, width: 0, height: 10 }, 480, 140)).toBeNull();
    expect(
      cropArea({ x: 0, y: 0, width: Number.NaN, height: 10 }, 480, 140),
    ).toBeNull();
    expect(cropArea(undefined, 0, 140)).toBeNull();
  });
});
