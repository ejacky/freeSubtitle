import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { TrackRecord } from '../src/types';
import { REALTIME_ASR_PROFILE } from '../src/lib/asr/realtime';
import { TrackWriter } from '../src/lib/track-writer';

function track(cues = 0): TrackRecord {
  return {
    version: 2,
    asrProfile: REALTIME_ASR_PROFILE,
    timelineVersion: 2,
    mediaKey: 'm1',
    pageUrl: 'https://example.test/watch',
    title: 'x',
    duration: 60,
    sourceLang: 'ja',
    targetLang: 'zh-CN',
    promptVersion: 1,
    cues: Array.from({ length: cues }, (_, i) => ({
      id: `c${i}`,
      start: i,
      end: i + 1,
      src: `s${i}`,
      zh: '',
      status: 'pending',
    })),
    processedChunks: [],
    status: 'partial',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('TrackWriter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('coalesces many updates into one put', async () => {
    const persist = vi.fn(async () => undefined);
    const prune = vi.fn(async () => undefined);
    const writer = new TrackWriter(persist, prune);
    const record = track();
    for (let i = 0; i < 100; i++) {
      writer.appendCue(record, {
        id: `c${i}`, start: i, end: i + 1, src: `s${i}`, zh: '', status: 'pending',
      });
    }
    await writer.flushNow('m1');
    expect(persist).toHaveBeenCalledTimes(1);
    expect(writer.stats.puts).toBe(1);
  });

  it('keeps a patch made while a save is in flight', async () => {
    let resolveFirst!: () => void;
    const first = new Promise<void>((resolve) => { resolveFirst = resolve; });
    const persist = vi.fn()
      .mockImplementationOnce(() => first)
      .mockResolvedValue(undefined);
    const writer = new TrackWriter(persist, async () => undefined);
    const record = track(1);
    writer.patchCue(record, 'c0', { zh: '一' });
    const flushing = writer.flushNow('m1');
    writer.patchCue(record, 'c0', { zh: '二' });
    resolveFirst();
    await flushing;
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('cancel prevents a later flush from writing', async () => {
    const persist = vi.fn(async () => undefined);
    const writer = new TrackWriter(persist, async () => undefined);
    writer.markDirty(track());
    await writer.cancel('m1');
    vi.advanceTimersByTime(2000);
    await Promise.resolve();
    expect(persist).not.toHaveBeenCalled();
  });
});
