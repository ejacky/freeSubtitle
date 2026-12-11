import { describe, expect, it } from 'vitest';
import {
  LIVE_TRANSLATE_TIMEOUT_MS,
  MIN_PROVIDER_BUDGET_MS,
  providerShare,
} from '../src/lib/translate/budget';

describe('providerShare', () => {
  it('keeps the live budget at 10s so two providers get 5s each', () => {
    expect(LIVE_TRANSLATE_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(providerShare(LIVE_TRANSLATE_TIMEOUT_MS, 2, 0)).toBe(5_000);
    expect(providerShare(5_000, 2, 1)).toBe(5_000);
  });

  it('gives a single provider the whole budget', () => {
    expect(providerShare(10_000, 1, 0)).toBe(10_000);
    expect(providerShare(3_000, 1, 0)).toBe(3_000);
  });

  it('reserves a full floor for the fallback when the budget allows', () => {
    // 10s live budget, two providers: 5s each instead of the old 2.5s split.
    expect(providerShare(10_000, 2, 0)).toBe(MIN_PROVIDER_BUDGET_MS);
    expect(providerShare(5_000, 2, 1)).toBe(MIN_PROVIDER_BUDGET_MS);
  });

  it('never starves the fallback when the budget is short', () => {
    // 150ms total: 75ms each, so the timeout-fallback test still reaches OpenCode.
    expect(providerShare(150, 2, 0)).toBe(75);
    expect(providerShare(75, 2, 1)).toBe(75);
  });

  it('caps at the remaining budget', () => {
    // remaining is recomputed between providers, so feed the post-share value.
    expect(providerShare(300, 3, 0)).toBe(100);
    expect(providerShare(200, 3, 1)).toBe(100);
    expect(providerShare(100, 3, 2)).toBe(100);
    expect(providerShare(0, 2, 0)).toBe(0);
  });

  it('handles an empty chain', () => {
    expect(providerShare(1_000, 0, 0)).toBe(1_000);
  });
});
