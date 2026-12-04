/**
 * Send actions for a customer statement. A reminder only makes sense when the
 * customer owes money and has a usable phone number; a settled or in-credit
 * customer can still receive the statement PDF.
 */
export type CustomerStatementSendKind = 'reminder' | 'statement';

export function statementSendKinds(
  hasReminder: boolean,
  canExportStatement: boolean,
): CustomerStatementSendKind[] {
  const kinds: CustomerStatementSendKind[] = [];
  if (hasReminder) kinds.push('reminder');
  if (canExportStatement) kinds.push('statement');
  return kinds;
}

/** Keep an open sheet usable if the balance or permissions change underneath it. */
export function activeStatementSendKind(
  selected: CustomerStatementSendKind,
  hasReminder: boolean,
  canExportStatement: boolean,
): CustomerStatementSendKind | null {
  if (selected === 'reminder' && hasReminder) return 'reminder';
  if (canExportStatement) return 'statement';
  if (hasReminder) return 'reminder';
  return null;
}
