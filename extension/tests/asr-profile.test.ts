import { describe, expect, it } from 'vitest';
import {
  REALTIME_ASR_MODEL,
  REALTIME_ASR_PROFILE,
  buildRealtimeAsrProfile,
} from '../src/lib/asr/realtime';
import { DEFAULT_VAD } from '../src/lib/messaging/protocol';

describe('realtime ASR profile', () => {
  it('is stable for the default model and VAD', () => {
    expect(buildRealtimeAsrProfile(REALTIME_ASR_MODEL, DEFAULT_VAD)).toBe(
      REALTIME_ASR_PROFILE,
    );
  });

  it('changes when the model changes', () => {
    expect(
      buildRealtimeAsrProfile('whisper-large-v3', DEFAULT_VAD),
    ).not.toBe(REALTIME_ASR_PROFILE);
  });

  it('changes when a VAD field changes', () => {
    expect(
      buildRealtimeAsrProfile(REALTIME_ASR_MODEL, {
        ...DEFAULT_VAD,
        maxSegmentMs: 12000,
      }),
    ).not.toBe(REALTIME_ASR_PROFILE);
  });
});
