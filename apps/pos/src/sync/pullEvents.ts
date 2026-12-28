/**
 * Tiny event seam between pull/snapshot (sync engine chunk) and Home's attention
 * refresh (home chunk). Keeps Home from importing the whole sync/pull module.
 */
export type PullTablesListener = (tables: ReadonlySet<string> | null) => void;

const listeners = new Set<PullTablesListener>();

export function onPullTables(listener: PullTablesListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyPullTables(tables: ReadonlySet<string> | null): void {
  for (const listener of [...listeners]) listener(tables);
}
