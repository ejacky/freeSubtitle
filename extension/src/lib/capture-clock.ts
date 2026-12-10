export const CAPTURE_UNANCHORED = -1;

export interface SegmentWindow {
  anchor: number;
  start: number;
  end: number;
}

export function isCaptureAnchored(anchor: number): boolean {
  return Number.isFinite(anchor) && anchor >= 0;
}

export function reanchorValue(timeKnown: boolean, currentTime: number): number {
  return timeKnown && Number.isFinite(currentTime) && currentTime >= 0
    ? Math.max(0, currentTime)
    : CAPTURE_UNANCHORED;
}

export function anchorCaptureTime(current: number, sample: number, timeKnown: boolean): number {
  if (isCaptureAnchored(current)) return current;
  return timeKnown && Number.isFinite(sample) && sample >= 0 ? Math.max(0, sample) : CAPTURE_UNANCHORED;
}

export function computeSegmentAnchor(currentTime: number, t1: number, timeKnown: boolean): number {
  if (!timeKnown || !Number.isFinite(currentTime) || !Number.isFinite(t1) || t1 < 0) {
    return CAPTURE_UNANCHORED;
  }
  const anchor = currentTime - t1;
  // Negative means the video (re)started after capture began: clamping to 0
  // would look like a valid anchor and shift every later cue by that delta.
  return anchor < 0 ? CAPTURE_UNANCHORED : anchor;
}

export function computeSegmentWindow(anchor: number, t0: number, t1: number): SegmentWindow | null {
  if (!isCaptureAnchored(anchor) || !Number.isFinite(t0) || !Number.isFinite(t1) || t0 < 0 || t1 < 0) {
    return null;
  }
  const start = Math.max(0, anchor + t0);
  const end = Math.max(start + 0.1, anchor + t1);
  return { anchor, start, end };
}

export interface AnchorableVideo {
  currentTime: number;
  duration: number;
  area: number;
}

/**
 * A video may anchor the audio clock only when it belongs to the active frame
 * and is a real element rather than the `ZERO` placeholder the content script
 * sends when a frame has no <video> yet (area and duration are both 0 there).
 * Anchoring the placeholder would pin the whole session to 0.
 */
export function canAnchorFromVideo(
  activeFrameId: number | undefined,
  frameId: number,
  video: AnchorableVideo,
): boolean {
  if (activeFrameId !== frameId) return false;
  if (!(video.duration > 0) && !(video.area > 0)) return false;
  return Number.isFinite(video.currentTime) && video.currentTime >= 0;
}
