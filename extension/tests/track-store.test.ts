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

function record(index: number, promptVersion = 1): TrackRecord {
  return {
    version: 1,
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
    expect(await getTrack('m1', { promptVersion: 2 })).toBeNull();
    expect(await getTrack('m1', { promptVersion: 1 })).not.toBeNull();
  });
});
