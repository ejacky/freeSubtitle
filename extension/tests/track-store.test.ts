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
    expect(await getTrack('m1', { promptVersion: 2, asrProfile: REALTIME_ASR_PROFILE })).toBeNull();
    expect(await getTrack('m1', { promptVersion: 1, asrProfile: REALTIME_ASR_PROFILE })).not.toBeNull();
  });

  it('ignores legacy version 1 tracks', async () => {
    await saveTrack({ ...record(2), version: 1 } as unknown as TrackRecord);
    expect(await getTrack('m2')).toBeNull();
  });

  it('ignores a track from another ASR profile', async () => {
    await saveTrack(record(3));
    expect(
      await getTrack('m3', { promptVersion: 1, asrProfile: 'realtime-v2' }),
    ).toBeNull();
  });
});
