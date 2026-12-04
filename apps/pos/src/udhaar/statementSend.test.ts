import { describe, expect, it } from 'vitest';
import {
  activeStatementSendKind,
  statementSendKinds,
} from './statementSend.ts';

describe('customer statement send actions', () => {
  it('does not offer a reminder to a settled or in-credit customer', () => {
    expect(statementSendKinds(false, true)).toEqual(['statement']);
    expect(activeStatementSendKind('reminder', false, true)).toBe('statement');
  });

  it('offers a reminder only while the customer owes money', () => {
    expect(statementSendKinds(true, true)).toEqual(['reminder', 'statement']);
    expect(statementSendKinds(true, false)).toEqual(['reminder']);
    expect(activeStatementSendKind('statement', true, false)).toBe('reminder');
  });

  it('offers nothing when the user cannot export and there is no reminder', () => {
    expect(statementSendKinds(false, false)).toEqual([]);
    expect(activeStatementSendKind('reminder', false, false)).toBeNull();
  });
});
