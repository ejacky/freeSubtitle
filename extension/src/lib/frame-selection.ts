export interface FrameCandidate {
  frameId: number;
  playing: boolean;
  area: number;
}

/** Prefer a playing frame, but keep the current frame unless a new one is clearly larger. */
export function selectFrame(
  candidates: FrameCandidate[],
  activeFrameId?: number,
  areaSwitchRatio = 1.3,
): number | undefined {
  if (candidates.length === 0) return undefined;
  let best: FrameCandidate | null = null;
  for (const candidate of candidates) {
    if (!best) {
      best = candidate;
      continue;
    }
    if (candidate.playing !== best.playing) {
      if (candidate.playing) best = candidate;
      continue;
    }
    if (candidate.area > best.area) best = candidate;
  }
  if (!best) return undefined;

  const current = candidates.find((candidate) => candidate.frameId === activeFrameId);
  if (!current) return best.frameId;
  if (best.frameId === current.frameId) return current.frameId;
  if (best.playing && !current.playing) return best.frameId;
  if (best.playing === current.playing && best.area > current.area * areaSwitchRatio) {
    return best.frameId;
  }
  return current.frameId;
}
