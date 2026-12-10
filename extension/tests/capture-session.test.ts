import { describe, expect, it } from 'vitest';
import { computeBeginResume, shouldAcceptSegment } from '../src/lib/capture-session';
import { CAPTURE_UNANCHORED } from '../src/lib/capture-clock';

describe('capture session helpers', () => {
  it('increments epoch and reanchors atomically', () => {
    expect(computeBeginResume(3, true, 42.5)).toEqual({ epoch: 4, anchor: 42.5 });
    expect(computeBeginResume(3, false, 42.5)).toEqual({
      epoch: 4,
      anchor: CAPTURE_UNANCHORED,
    });
  });

  it('requires both generation and epoch to match', () => {
    expect(shouldAcceptSegment(2, 2, 5, 5)).toBe(true);
    expect(shouldAcceptSegment(1, 2, 5, 5)).toBe(false);
    expect(shouldAcceptSegment(2, 2, 4, 5)).toBe(false);
  });
});
