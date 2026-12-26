import { describe, expect, it } from 'vitest';
import { pageClass } from './classes.ts';

describe('pageClass', () => {
  it('uses the standard page gutters without save-bar clearance by default', () => {
    const className = pageClass('standard', 'gap-4');
    expect(className).toContain('max-w-[1152px]');
    expect(className).toContain('p-4 xl:p-6');
    expect(className).not.toContain('pb-28');
  });

  it('reserves fixed save-bar clearance at every breakpoint', () => {
    expect(pageClass('standard', 'gap-4', 'save-bar')).toContain(
      'p-4 xl:p-6 pb-28 xl:pb-28',
    );
  });
});
