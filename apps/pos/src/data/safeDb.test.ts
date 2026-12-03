import { describe, expect, it } from 'vitest';
import { safeDbQuery } from './safeDb.ts';

describe('safeDbQuery', () => {
  it('returns the fallback for a closing/closed tenant database', async () => {
    for (const name of ['NoActiveTenantError', 'DatabaseClosedError']) {
      const error = new Error(name);
      error.name = name;
      await expect(
        safeDbQuery(() => Promise.reject(error), 'fallback'),
      ).resolves.toBe('fallback');
    }
  });

  it('rethrows a real query error', async () => {
    const error = new Error('schema mismatch');
    await expect(
      safeDbQuery(() => Promise.reject(error), 'fallback'),
    ).rejects.toBe(error);
  });
});
