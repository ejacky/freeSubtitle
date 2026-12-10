import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackWriter } from '../src/lib/track-writer';
import { TrackWriterRegistry } from '../src/lib/track-writer-registry';
import type { TrackCue, TrackRecord } from '../src/types';

function record(): TrackRecord {
  return {
    version: 2,
    asrProfile: 'test',
    timelineVersion: 2,
    mediaKey: 'm1',
    pageUrl: 'https://example.test/watch',
    title: 't',
    duration: 600,
    sourceLang: 'ja',
    targetLang: 'zh-CN',
    promptVersion: 1,
    cues: [],
    processedChunks: [],
    status: 'partial',
    createdAt: 0,
    updatedAt: 0,
  };
}

function cue(id: string, start: number, end: number, status: TrackCue['status'] = 'pending'): TrackCue {
  return { id, start, end, src: 'テスト', zh: status === 'ok' ? '测试' : '', status };
}

describe('TrackWriter guards', () => {
  let persisted: TrackRecord[];
  let writer: TrackWriter;

  beforeEach(() => {
    persisted = [];
    writer = new TrackWriter(
      async (snapshot) => {
        persisted.push(snapshot);
      },
      async () => undefined,
    );
  });

  it('refuses a blanket flush without a mediaKey', async () => {
    const track = record();
    writer.appendCue(track, cue('a', 0, 1));
    await writer.flushNow(undefined);
    expect(persisted).toHaveLength(0);
  });

  it('drops writes from before a clear-generation bump', async () => {
    const track = record();
    writer.appendCue(track, cue('a', 0, 1));
    writer.bumpClearGeneration();
    await writer.flushNow('m1');
    expect(persisted).toHaveLength(0);
  });

  it('does not overwrite a translated cue with a different window', () => {
    const track = record();
    writer.appendCue(track, cue('a', 0, 1, 'ok'));
    writer.appendCue(track, cue('b', 0, 1, 'ok'));
    // Same id, different window: the ok cue must win (re-captured seconds).
    writer.appendCue(track, { ...cue('a', 3, 4), status: 'pending', zh: '' });
    expect(track.cues).toHaveLength(1);
    expect(track.cues[0]!.start).toBe(0);
    expect(track.cues[0]!.zh).toBe('测试');
  });

  it('skips a new cue already covered by a translated one', () => {
    const track = record();
    writer.appendCue(track, cue('a', 0, 2, 'ok'));
    writer.appendCue(track, cue('b', 0.1, 1.9, 'pending'));
    expect(track.cues).toHaveLength(1);
  });

  it('still replaces its own pending cue with the same id', () => {
    const track = record();
    writer.appendCue(track, cue('a', 0, 1, 'pending'));
    writer.appendCue(track, cue('a', 0, 1, 'ok'));
    expect(track.cues).toHaveLength(1);
    expect(track.cues[0]!.zh).toBe('测试');
  });

  it('never downgrades a translated cue when the same window is re-recognized', () => {
    const track = record();
    writer.appendCue(track, cue('a', 0, 1, 'ok'));
    writer.appendCue(track, cue('a', 0, 1, 'pending'));
    expect(track.cues).toHaveLength(1);
    expect(track.cues[0]!.status).toBe('ok');
    expect(track.cues[0]!.zh).toBe('测试');
  });

  it('only drops the cleared mediaKey pending write', async () => {
    const trackA = record();
    const trackB = { ...record(), mediaKey: 'm2' };
    writer.appendCue(trackA, cue('a', 0, 1));
    writer.appendCue(trackB, cue('b', 0, 1));
    writer.bumpClearGeneration('m1');
    await writer.flushNow('m2');
    expect(persisted.map((item) => item.mediaKey)).toEqual(['m2']);
  });
});

describe('TrackWriterRegistry leases', () => {
  it('allows one owner per mediaKey and releases explicitly', () => {
    const registry = new TrackWriterRegistry();
    expect(registry.claim('m1', 'session')).toBe(true);
    expect(registry.claim('m1', 'backfill')).toBe(false);
    expect(registry.holder('m1')).toBe('session');
    registry.release('m1', 'backfill');
    expect(registry.holder('m1')).toBe('session');
    registry.release('m1', 'session');
    expect(registry.claim('m1', 'backfill')).toBe(true);
  });

  it('treats sessions without a track as free', () => {
    const registry = new TrackWriterRegistry();
    expect(registry.claim(undefined, 'session')).toBe(true);
    registry.release(undefined, 'session');
  });

  it('exposes the writer clear generation', () => {
    const registry = new TrackWriterRegistry();
    expect(registry.clearGeneration).toBe(0);
    registry.bumpClearGeneration();
    expect(registry.clearGeneration).toBe(1);
  });
});
