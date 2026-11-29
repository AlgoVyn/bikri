import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getUpdateSnapshot,
  resetUpdateStore,
  setApplyUpdate,
  setUpdateReady,
  subscribeUpdate,
} from './updateStore.ts';

afterEach(resetUpdateStore);

describe('update store', () => {
  it('notifies subscribers when the apply function arrives', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeUpdate(listener);
    const apply = vi.fn();
    setApplyUpdate(apply);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getUpdateSnapshot().applyUpdate).toBe(apply);
    unsubscribe();
  });

  it('keeps the new apply function when an update becomes ready', () => {
    const apply = vi.fn();
    setApplyUpdate(apply);
    setUpdateReady(true);
    expect(getUpdateSnapshot()).toMatchObject({ updateReady: true });
    getUpdateSnapshot().applyUpdate();
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
