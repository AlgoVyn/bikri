import { describe, expect, it, vi } from 'vitest';
import {
  initializeFileUsage,
  MAX_TENANT_FILE_BYTES,
  MAX_USAGE_OBJECTS,
} from '../src/platform/fileUsage.ts';

describe('file usage initialization', () => {
  it('stops at the bounded object cap instead of exhausting the request budget', async () => {
    const list = vi.fn(async () => ({
      objects: Array.from({ length: 1000 }, () => ({ size: 1 })),
      truncated: true,
      cursor: 'next',
    }));
    let bound: unknown[] = [];
    const run = vi.fn(async () => ({ meta: { changes: 1 } }));
    const env = {
      FILES: { list },
      DB: {
        prepare: () => ({
          bind: (...args: unknown[]) => {
            bound = args;
            return { run };
          },
        }),
      },
    };
    await initializeFileUsage(env as never, 't1');
    expect(list).toHaveBeenCalledTimes(MAX_USAGE_OBJECTS / 1000);
    expect(bound).toEqual(['t1', MAX_TENANT_FILE_BYTES]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
