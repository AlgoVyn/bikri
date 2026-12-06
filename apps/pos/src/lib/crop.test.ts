import { describe, expect, it } from 'vitest';
import {
  CROP_MIN,
  type CropArea,
  clampCropArea,
  defaultSelection,
  drawSelection,
  moveSelection,
  resizeSelection,
  resizeSelectionByKeys,
} from './crop.ts';

function expectCrop(actual: CropArea, expected: CropArea) {
  expect(actual.x).toBeCloseTo(expected.x, 6);
  expect(actual.y).toBeCloseTo(expected.y, 6);
  expect(actual.width).toBeCloseTo(expected.width, 6);
  expect(actual.height).toBeCloseTo(expected.height, 6);
}

describe('crop geometry', () => {
  it('defaults to the whole image, or the largest centred square', () => {
    expectCrop(defaultSelection(300, 100, null), {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
    expectCrop(defaultSelection(1200, 800, 1), {
      x: 200 / 1200,
      y: 0,
      width: 800 / 1200,
      height: 1,
    });
    expectCrop(defaultSelection(600, 900, 1), {
      x: 0,
      y: 150 / 900,
      width: 1,
      height: 600 / 900,
    });
    expectCrop(defaultSelection(0, 0, 1), {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
  });

  it('clamps a pixel crop to the source image', () => {
    expect(clampCropArea(undefined, 300, 100)).toEqual({
      x: 0,
      y: 0,
      width: 300,
      height: 100,
    });
    expect(
      clampCropArea({ x: 290, y: 90, width: 40, height: 40 }, 300, 100),
    ).toEqual({ x: 290, y: 90, width: 10, height: 10 });
    expect(
      clampCropArea({ x: -10, y: -5, width: 30, height: 20 }, 300, 100),
    ).toEqual({ x: 0, y: 0, width: 30, height: 20 });
    expect(
      clampCropArea({ x: 0, y: 0, width: 0, height: 1 }, 300, 100),
    ).toBeNull();
    expect(
      clampCropArea({ x: 0, y: 0, width: Number.NaN, height: 1 }, 300, 100),
    ).toBeNull();
  });

  it('draws a new free selection from any corner', () => {
    expectCrop(
      drawSelection({ x: 0.7, y: 0.8 }, { x: 0.2, y: 0.3 }, 300, 100, null),
      { x: 0.2, y: 0.3, width: 0.5, height: 0.5 },
    );
    expectCrop(
      drawSelection({ x: 0.2, y: 0.3 }, { x: 0.7, y: 0.8 }, 300, 100, null),
      { x: 0.2, y: 0.3, width: 0.5, height: 0.5 },
    );
  });

  it('keeps a drawn photo selection square in source pixels', () => {
    // 1200×800: a normalised height of 0.6 is a 480 px square with width 0.4.
    expectCrop(
      drawSelection({ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.7 }, 1200, 800, 1),
      { x: 0.1, y: 0.1, width: 0.4, height: 0.6 },
    );
  });

  it('clamps a square drawn at the image edge', () => {
    expectCrop(
      drawSelection({ x: 0.9, y: 0.9 }, { x: 1, y: 1 }, 1200, 800, 1),
      { x: 0.9, y: 0.9, width: 0.1 / 1.5, height: 0.1 },
    );
  });

  it('moves without leaving the image', () => {
    expectCrop(
      moveSelection({ x: 0.2, y: 0.2, width: 0.5, height: 0.5 }, 0.5, -0.5),
      { x: 0.5, y: 0, width: 0.5, height: 0.5 },
    );
    expectCrop(
      moveSelection({ x: 0.2, y: 0.2, width: 0.5, height: 0.5 }, -0.5, -0.5),
      { x: 0, y: 0, width: 0.5, height: 0.5 },
    );
  });

  it('resizes from a corner or edge without flipping', () => {
    const initial = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };
    expectCrop(
      resizeSelection(initial, 'e', { x: 0.8, y: 0.9 }, 300, 100, null),
      { x: 0.2, y: 0.2, width: 0.6, height: 0.4 },
    );
    expectCrop(
      resizeSelection(initial, 'w', { x: 0.05, y: 0.5 }, 300, 100, null),
      { x: 0.05, y: 0.2, width: 0.55, height: 0.4 },
    );
    expectCrop(
      resizeSelection(initial, 'n', { x: 0.5, y: 0.9 }, 300, 100, null),
      {
        x: 0.2,
        y: 0.55,
        width: 0.4,
        height: CROP_MIN,
      },
    );
    expectCrop(
      resizeSelection(initial, 'se', { x: 0.9, y: 0.9 }, 300, 100, null),
      { x: 0.2, y: 0.2, width: 0.7, height: 0.7 },
    );
  });

  it('resizes a photo selection while keeping it square', () => {
    const initial = defaultSelection(1200, 800, 1);
    const next = resizeSelection(
      initial,
      'nw',
      { x: 0.5, y: 0.5 },
      1200,
      800,
      1,
    );
    expect(next.x).toBeCloseTo(0.5);
    expect(next.y).toBeCloseTo(0.5);
    expect(next.width * 1200).toBeCloseTo(next.height * 800);
    expect(next.width * 1200).toBeCloseTo(400);
  });

  it('shrinks a square selection on an extreme panorama', () => {
    const initial = defaultSelection(2100, 100, 1);
    const dragged = resizeSelection(
      initial,
      'se',
      {
        x: initial.x + initial.width / 2,
        y: 0.5,
      },
      2100,
      100,
      1,
    );
    expect(dragged.width * 2100).toBeLessThan(100);
    expect(dragged.width * 2100).toBeGreaterThan(1);
    expect(dragged.width * 2100).toBeCloseTo(dragged.height * 100);

    const drawn = drawSelection(
      { x: initial.x, y: 0 },
      { x: initial.x + 0.01, y: 0.01 },
      2100,
      100,
      1,
    );
    expect(drawn.width * 2100).toBeLessThan(100);
    expect(drawn.width * 2100).toBeCloseTo(drawn.height * 100);
  });

  it('resizes with the keyboard and keeps the photo square', () => {
    const initial = defaultSelection(1200, 800, 1);
    const smaller = resizeSelectionByKeys(initial, -0.2, 0, 1200, 800, 1);
    expect(smaller.width * 1200).toBeCloseTo(560);
    expect(smaller.height * 800).toBeCloseTo(560);
    const taller = resizeSelectionByKeys(smaller, 0, 0.1, 1200, 800, 1);
    expect(taller.width * 1200).toBeCloseTo(640);
    expect(taller.height * 800).toBeCloseTo(640);
  });

  it('resizes with the keyboard without a fixed aspect', () => {
    expectCrop(
      resizeSelectionByKeys(
        { x: 0, y: 0, width: 1, height: 1 },
        -0.2,
        0,
        300,
        100,
        null,
      ),
      { x: 0, y: 0, width: 0.8, height: 1 },
    );
  });
});
