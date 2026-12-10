import { describe, expect, it } from 'vitest';
import {
  CAPTURE_UNANCHORED,
  anchorCaptureTime,
  canAnchorFromVideo,
  computeSegmentAnchor,
  computeSegmentWindow,
  isCaptureAnchored,
  reanchorValue,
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

  it('only anchors the active frame of a real video', () => {
    const real = { currentTime: 12.5, duration: 600, area: 640 * 360 };
    expect(canAnchorFromVideo(3, 3, real)).toBe(true);
    expect(canAnchorFromVideo(1, 3, real)).toBe(false);
    expect(canAnchorFromVideo(undefined, 3, real)).toBe(false);
  });

  it('never anchors the ZERO placeholder the content script sends', () => {
    const zero = { currentTime: 0, duration: 0, area: 0 };
    expect(canAnchorFromVideo(0, 0, zero)).toBe(false);
    // A real video element before metadata loads still has layout.
    expect(canAnchorFromVideo(0, 0, { currentTime: 0, duration: 0, area: 640 * 360 })).toBe(true);
    expect(canAnchorFromVideo(0, 0, { currentTime: Number.NaN, duration: 60, area: 0 })).toBe(false);
  });
});
