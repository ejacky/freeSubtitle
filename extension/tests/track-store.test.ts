import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getTrack,
  pruneTracks,
  resetDbForTests,
  saveTrack,
  setIdbFactory,
} from '../src/lib/track-store';
import type { TrackRecord } from '../src/types';
import { REALTIME_ASR_PROFILE } from '../src/lib/asr/realtime';

function record(index: number, promptVersion = 1): TrackRecord {
  return {
    version: 2,
    asrProfile: REALTIME_ASR_PROFILE,
    timelineVersion: 2,
    mediaKey: `m${index}`,
    pageUrl: 'https://example.test/watch',
    title: `t${index}`,
    duration: 60,
    sourceLang: 'ja',
    targetLang: 'zh-CN',
    promptVersion,
    cues: [],
    processedChunks: [],
    status: 'partial',
    createdAt: index,
    updatedAt: index,
  };
}

beforeEach(async () => {
  await resetDbForTests();
  setIdbFactory(indexedDB);
});

describe('track store', () => {
  it('prunes the oldest tracks and protects the active key', async () => {
    for (let i = 0; i < 51; i++) await saveTrack(record(i));
    await pruneTracks('m0');
    expect(await getTrack('m0')).not.toBeNull();
    expect(await getTrack('m1')).toBeNull();
    expect(await getTrack('m50')).not.toBeNull();
  });

  it('ignores a track from another prompt version', async () => {
    await saveTrack(record(1, 1));
    expect(await getTrack('m1', { promptVersion: 2, asrProfile: REALTIME_ASR_PROFILE, timelineVersion: 2 })).toBeNull();
    expect(await getTrack('m1', { promptVersion: 1, asrProfile: REALTIME_ASR_PROFILE, timelineVersion: 2 })).not.toBeNull();
  });

  it('ignores tracks without the current timeline version', async () => {
    const legacy = { ...record(4) } as unknown as Record<string, unknown>;
    delete legacy.timelineVersion;
    await saveTrack(legacy as unknown as TrackRecord);
    expect(await getTrack('m4')).toBeNull();
  });

  it('ignores legacy version 1 tracks', async () => {
    await saveTrack({ ...record(2), version: 1 } as unknown as TrackRecord);
    expect(await getTrack('m2')).toBeNull();
  });

  it('keeps a track usable after the translation provider changes', async () => {
    const rec = { ...record(5), providerModel: 'deepl' };
    await saveTrack(rec);
    expect(await getTrack('m5')).not.toBeNull();
    expect(
      await getTrack('m5', {
        promptVersion: 1,
        asrProfile: REALTIME_ASR_PROFILE,
        timelineVersion: 2,
      }),
    ).not.toBeNull();
  });

  it('ignores a track from another ASR profile', async () => {
    await saveTrack(record(3));
    expect(
      await getTrack('m3', { promptVersion: 1, asrProfile: 'realtime-v2', timelineVersion: 2 }),
    ).toBeNull();
  });
});
