import { describe, expect, it } from 'vitest';
import { A4_HEIGHT, A4_WIDTH } from './paginate.ts';

describe('A4 canvas geometry', () => {
  it('is 210 × 297 mm at 150 dpi', () => {
    expect((A4_WIDTH / 150) * 25.4).toBeCloseTo(210, 0);
    expect((A4_HEIGHT / 150) * 25.4).toBeCloseTo(297, 0);
  });
});
