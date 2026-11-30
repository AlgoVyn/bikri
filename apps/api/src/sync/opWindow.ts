import type { PushOp } from './opSchema.ts';

/**
 * Keeps whole transactions whose every op passes `accept`. An op without a
 * numeric timestamp makes the whole transaction ineligible: a partial import
 * would break the transaction's invariants.
 */
function wholeTransactions(
  ops: PushOp[],
  accept: (created: number) => boolean,
): PushOp[] {
  const ok = new Map<string, boolean>();
  for (const op of ops) {
    const created = op.created_at ?? op.row?.updated_at ?? op.row?.created_at;
    const fine = typeof created === 'number' && accept(created);
    ok.set(op.tx_id, (ok.get(op.tx_id) ?? true) && fine);
  }
  return ops.filter((op) => ok.get(op.tx_id) === true);
}

/** Whole transactions created at or before `limit` (read-only grace window). */
export function opsCreatedAtOrBefore(ops: PushOp[], limit: number): PushOp[] {
  return wholeTransactions(ops, (created) => created <= limit);
}

/** Whole transactions created strictly before `limit`. */
export function opsCreatedBefore(ops: PushOp[], limit: number): PushOp[] {
  return wholeTransactions(ops, (created) => created < limit);
}
