import { describe, expect, it } from 'vitest';
import { isNoopSeek } from '../src/lib/seek';

describe('isNoopSeek', () => {
  it('ignores identical positions', () => {
    expect(isNoopSeek(406.089, 406.089)).toBe(true);
  });

  it('ignores tiny jitter', () => {
    expect(isNoopSeek(397.416, 397.419)).toBe(true);
  });

  it('keeps real seeks', () => {
    expect(isNoopSeek(347.375, 406.089)).toBe(false);
    expect(isNoopSeek(398.083, 388.234)).toBe(false);
  });
});
