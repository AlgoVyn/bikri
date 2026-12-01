import { describe, expect, it } from 'vitest';
import { CallBudget } from '../src/sync/applyOpsShared.ts';

describe('API-L2: the D1 call budget counts real calls', () => {
  it('counts an over-budget call instead of hiding it', () => {
    const budget = new CallBudget(2);
    expect(budget.take()).toBe(true);
    expect(budget.take(2)).toBe(false);
    expect(budget.used).toBe(3);
  });

  it('keeps counting after the soft cap', () => {
    const budget = new CallBudget(1);
    budget.take();
    budget.take();
    budget.take();
    expect(budget.used).toBe(3);
  });
});
