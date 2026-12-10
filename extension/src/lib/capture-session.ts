import { CAPTURE_UNANCHORED, reanchorValue } from './capture-clock';

export function computeBeginResume(
  prevEpoch: number,
  timeKnown: boolean,
  currentTime: number,
): { epoch: number; anchor: number } {
  return {
    epoch: Math.max(0, prevEpoch) + 1,
    anchor: reanchorValue(timeKnown, currentTime),
  };
}

export function shouldAcceptSegment(
  eventGeneration: number,
  sessionGeneration: number,
  eventEpoch: number,
  sessionEpoch: number,
): boolean {
  return eventGeneration === sessionGeneration && eventEpoch === sessionEpoch;
}

export const TIMELINE_VERSION = 2;
export { CAPTURE_UNANCHORED };
