/**
 * Send actions for a customer statement. A reminder only makes sense when the
 * customer owes money; a settled or in-credit customer can still receive the
 * statement PDF. The phone check happens inside the share sheet so a negative
 * balance never offers a payment-chasing action.
 */
export type CustomerStatementSendKind = 'reminder' | 'statement';

export function statementSendKinds(
  hasBalance: boolean,
  canExportStatement: boolean,
): CustomerStatementSendKind[] {
  const kinds: CustomerStatementSendKind[] = [];
  if (hasBalance) kinds.push('reminder');
  if (canExportStatement) kinds.push('statement');
  return kinds;
}

/** Keep an open sheet usable if the balance or permissions change underneath it. */
export function activeStatementSendKind(
  selected: CustomerStatementSendKind,
  hasBalance: boolean,
  canExportStatement: boolean,
): CustomerStatementSendKind | null {
  if (selected === 'reminder' && hasBalance) return 'reminder';
  if (canExportStatement) return 'statement';
  if (hasBalance) return 'reminder';
  return null;
}
