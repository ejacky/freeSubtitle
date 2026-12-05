import { describe, expect, it } from 'vitest';
import { selectFrame } from '../src/lib/frame-selection';

describe('selectFrame', () => {
  it('switches when the current frame is not playing', () => {
    expect(selectFrame([
      { frameId: 1, playing: false, area: 1000 },
      { frameId: 2, playing: true, area: 300 },
    ], 1)).toBe(2);
  });

  it('keeps a playing current frame when areas are close', () => {
    expect(selectFrame([
      { frameId: 1, playing: true, area: 1000 },
      { frameId: 2, playing: true, area: 1100 },
    ], 1)).toBe(1);
  });

  it('switches when a new playing frame is clearly larger', () => {
    expect(selectFrame([
      { frameId: 1, playing: true, area: 1000 },
      { frameId: 2, playing: true, area: 1400 },
    ], 1)).toBe(2);
  });

  it('falls back to the best candidate when active is gone', () => {
    expect(selectFrame([{ frameId: 3, playing: false, area: 100 }], 9)).toBe(3);
  });
});
