import { DEFAULT_VAD, type VadConfig } from '../messaging/protocol';

/** Single source for the production ASR model. */
export const REALTIME_ASR_MODEL = 'whisper-large-v3-turbo';

export const REALTIME_PROMPT_CHARS = 160;

export const REALTIME_ASR = {
  vad: DEFAULT_VAD,
} as const;

export function buildRealtimeAsrProfile(model: string, vad: VadConfig): string {
  return [
    'realtime-v1',
    model,
    vad.frameMs,
    vad.startFrames,
    vad.silenceMs,
    vad.minSpeechMs,
    vad.maxSegmentMs,
    vad.preRollMs,
    vad.overlapMs ?? 300,
  ].join('|');
}

export const REALTIME_ASR_PROFILE = buildRealtimeAsrProfile(
  REALTIME_ASR_MODEL,
  DEFAULT_VAD,
);
