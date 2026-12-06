import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { composing, dialogOpen, ignoresHotkey } from '../lib/hotkeys.ts';

const CommandPalette = lazy(() =>
  import('./CommandPalette.tsx').then((module) => ({
    default: module.CommandPalette,
  })),
);

type Mode = 'commands' | 'shortcuts';

/**
 * Keeps `CommandPalette` (and Radix Dialog) out of the initial shell. The first
 * Ctrl/Cmd+K, `/`, `?` or `bikri:commands` event mounts it already open; the gate keeps its
 * listeners until the lazy chunk has mounted and then hands over, so a second hotkey
 * during the first load is not dropped.
 */
export function CommandPaletteGate() {
  const [mode, setMode] = useState<Mode | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    if (mode !== null && mounted) return;
    const request = (next: Mode) => setMode((previous) => previous ?? next);
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || composing(event)) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === 'k' &&
        !dialogOpen()
      ) {
        event.preventDefault();
        request('commands');
        return;
      }
      if (
        event.key === '/' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !dialogOpen() &&
        !ignoresHotkey(event.target)
      ) {
        event.preventDefault();
        request('commands');
        return;
      }
      if (event.key === '?' && !dialogOpen() && !ignoresHotkey(event.target)) {
        event.preventDefault();
        request('shortcuts');
      }
    };
    const onCommands = () => request('commands');
    const onShortcuts = () => request('shortcuts');
    window.addEventListener('keydown', onKey);
    window.addEventListener('bikri:commands', onCommands);
    window.addEventListener('bikri:shortcuts', onShortcuts);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('bikri:commands', onCommands);
      window.removeEventListener('bikri:shortcuts', onShortcuts);
    };
  }, [mode, mounted]);

  const onMounted = useCallback(() => setMounted(true), []);

  if (mode === null) return null;
  return (
    <Suspense fallback={null}>
      <CommandPalette autoOpen={mode} onMounted={onMounted} />
    </Suspense>
  );
}
