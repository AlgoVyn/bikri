import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakeDb = {
  isOpen: () => boolean;
  hasFailed: () => boolean;
  close: () => void;
  on: (event: string, handler: () => void) => void;
};

const { openTenantDb, created, handlers } = vi.hoisted(() => {
  const created: FakeDb[] = [];
  const handlers = new Map<string, () => void>();
  const openTenantDb = vi.fn(() => {
    const db: FakeDb = {
      isOpen: () => false,
      hasFailed: () => false,
      close: vi.fn(),
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    };
    created.push(db);
    return db;
  });
  return { openTenantDb, created, handlers };
});

vi.mock('@bikri/db', () => ({ openTenantDb }));

describe('workerDb', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    created.length = 0;
    handlers.clear();
  });

  it('reuses one handle while Dexie is still opening and drops it on versionchange', async () => {
    const { dbFor } = await import('./workerDb.ts');
    const first = dbFor('t1');
    const second = dbFor('t1');
    expect(second).toBe(first);
    expect(openTenantDb).toHaveBeenCalledTimes(1);
    expect(first.isOpen()).toBe(false);
    expect(first.hasFailed()).toBe(false);

    handlers.get('versionchange')?.();
    expect(first.close).toHaveBeenCalledTimes(1);
    const third = dbFor('t1');
    expect(third).not.toBe(first);
    expect(openTenantDb).toHaveBeenCalledTimes(2);
  });
});
