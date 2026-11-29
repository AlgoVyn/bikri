import type { RefObject } from 'react';
import { useHotkey } from './hotkeys.ts';

/** F2 / Ctrl-F / Cmd-F focus the list search field. */
export function useSearchHotkey(ref: RefObject<HTMLInputElement | null>): void {
  useHotkey(
    (event) =>
      event.key === 'F2' ||
      ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f'),
    () => ref.current?.focus(),
    { inFields: true },
  );
}
