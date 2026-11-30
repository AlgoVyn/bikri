import { useCallback, useMemo, useRef } from 'react';

/**
 * Synchronous double-submit guard. React state only disables a button after the next
 * render, so two clicks (or Enter + click) in the same tick both pass a `pending`
 * check. `lock()` is set before the first `await`; `unlock()` in `finally`.
 */
export function useSubmitGuard(): {
  lock: () => boolean;
  unlock: () => void;
} {
  const locked = useRef(false);
  const lock = useCallback(() => {
    if (locked.current) return false;
    locked.current = true;
    return true;
  }, []);
  const unlock = useCallback(() => {
    locked.current = false;
  }, []);
  return useMemo(() => ({ lock, unlock }), [lock, unlock]);
}
