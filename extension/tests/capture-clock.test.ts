import { describe, expect, it } from 'vitest';
import {
  CAPTURE_UNANCHORED,
  anchorCaptureTime,
  computeSegmentAnchor,
  computeSegmentWindow,
  isCaptureAnchored,
  reanchorValue,
  shouldAnchorFrame,
} from '../src/lib/capture-clock';

describe('capture clock', () => {
  it('treats 0 as a valid anchor', () => {
    expect(isCaptureAnchored(0)).toBe(true);
    expect(anchorCaptureTime(CAPTURE_UNANCHORED, 0, true)).toBe(0);
    expect(anchorCaptureTime(0, 12.5, true)).toBe(0);
  });

  it('does not anchor without a known time', () => {
    expect(anchorCaptureTime(CAPTURE_UNANCHORED, 12.5, false)).toBe(CAPTURE_UNANCHORED);
    expect(reanchorValue(false, 12.5)).toBe(CAPTURE_UNANCHORED);
  });

  it('rejects invalid samples', () => {
    expect(anchorCaptureTime(CAPTURE_UNANCHORED, Number.NaN, true)).toBe(CAPTURE_UNANCHORED);
    expect(anchorCaptureTime(CAPTURE_UNANCHORED, -3, true)).toBe(CAPTURE_UNANCHORED);
    expect(computeSegmentWindow(CAPTURE_UNANCHORED, 0, 1)).toBeNull();
    expect(computeSegmentWindow(0, Number.NaN, 1)).toBeNull();
    expect(computeSegmentWindow(0, 1, Number.POSITIVE_INFINITY)).toBeNull();
    expect(computeSegmentWindow(0, -1, 1)).toBeNull();
    expect(computeSegmentWindow(0, 1, -1)).toBeNull();
    expect(computeSegmentWindow(-1, 0, 1)).toBeNull();
  });

  it('self-heals from the segment end minus t1', () => {
    expect(computeSegmentAnchor(10, 2, true)).toBe(8);
    expect(computeSegmentAnchor(10, 2, false)).toBe(CAPTURE_UNANCHORED);
  });

  it('builds clamped segment windows', () => {
    expect(computeSegmentWindow(10, 0.2, 0.5)).toEqual({
      anchor: 10,
      start: 10.2,
      end: 10.5,
    });
    const clamped = computeSegmentWindow(0, 0, 0);
    expect(clamped?.start).toBe(0);
    expect(clamped!.end - clamped!.start).toBeGreaterThanOrEqual(0.1);
  });

  it('only anchors the active frame', () => {
    expect(shouldAnchorFrame(undefined, 3)).toBe(true);
    expect(shouldAnchorFrame(1, 3)).toBe(false);
    expect(shouldAnchorFrame(1, 1)).toBe(true);
    expect(shouldAnchorFrame(0, 0)).toBe(true);
  });
});
