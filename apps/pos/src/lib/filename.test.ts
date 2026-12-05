import { describe, expect, it } from 'vitest';
import { safeFilename } from './filename.ts';

describe('safeFilename', () => {
  it('keeps the extension on a long party name', () => {
    const name = `statement-${'a'.repeat(150)}.pdf`;
    const out = safeFilename(name);
    expect(out.endsWith('.pdf')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(120);
  });

  it('does not leave a trailing dot after capping', () => {
    const out = safeFilename(`${'a'.repeat(119)}.${'b'.repeat(10)}`);
    expect(out.endsWith('.')).toBe(false);
  });

  it('does not split a surrogate pair', () => {
    const out = safeFilename(`${'a'.repeat(115)}😀😀.pdf`);
    expect(out.endsWith('.pdf')).toBe(true);
    expect(out).not.toContain('\uFFFD');
    expect(Array.from(out).some((char) => char === '😀')).toBe(true);
  });

  it('falls back when nothing usable remains', () => {
    expect(safeFilename('....')).toBe('document');
    expect(safeFilename('   ', 'file')).toBe('file');
  });
});
