import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_SEGMENTS,
  backlogCounts,
  clearBacklog,
  deleteSegment,
  listSegments,
  listTranslations,
  resetDbForTests,
  saveSegment,
  saveTranslation,
  setIdbFactory,
  type SegmentJob,
  type TranslationJob,
} from '../src/lib/backlog-store';

const BASE = Date.now();

function segment(id: string, createdAt: number, mediaKey = 'm1'): SegmentJob {
  return {
    id,
    mediaKey,
    timelineVersion: 2,
    start: Number(id),
    end: Number(id) + 1,
    t0: Number(id),
    t1: Number(id) + 1,
    wav: new ArrayBuffer(16),
    attempts: 0,
    createdAt: BASE + createdAt,
  };
}

function translation(cueId: string, mediaKey = 'm1'): TranslationJob {
  return {
    cueId,
    mediaKey,
    text: 'テスト',
    start: 0,
    end: 1,
    state: 'pending',
    attempts: 0,
    nextAttemptAt: 0,
    createdAt: Date.now(),
  };
}

describe('backlog store', () => {
  beforeEach(async () => {
    setIdbFactory(globalThis.indexedDB);
    await resetDbForTests();
    await clearBacklog();
  });

  it('stores and reads segments by age', async () => {
    await saveSegment(segment('1', 1));
    await saveSegment(segment('2', 2));
    const rows = await listSegments(10);
    expect(rows.map((row) => row.id)).toEqual(['1', '2']);
  });

  it('keeps at most MAX_SEGMENTS, evicting the oldest', async () => {
    let evictedTotal = 0;
    for (let i = 0; i < MAX_SEGMENTS + 3; i++) {
      const { evicted } = await saveSegment(segment(String(i), i));
      evictedTotal += evicted.length;
    }
    const rows = await listSegments(MAX_SEGMENTS + 10);
    expect(rows).toHaveLength(MAX_SEGMENTS);
    expect(rows[0]!.id).toBe('3');
    expect(evictedTotal).toBe(3);
  });

  it('deletes one segment without touching others', async () => {
    await saveSegment(segment('1', 1));
    await saveSegment(segment('2', 2));
    await deleteSegment('m1', '1');
    const rows = await listSegments(10);
    expect(rows.map((row) => row.id)).toEqual(['2']);
  });

  it('honours nextAttemptAt for translations', async () => {
    const soon = { ...translation('a'), nextAttemptAt: 0 };
    const later = { ...translation('b'), nextAttemptAt: Date.now() + 60_000 };
    await saveTranslation(soon);
    await saveTranslation(later);
    const rows = await listTranslations(10);
    expect(rows.map((row) => row.cueId)).toEqual(['a']);
  });

  it('counts and clears per mediaKey', async () => {
    await saveSegment(segment('1', 1, 'm1'));
    await saveSegment(segment('2', 2, 'm2'));
    await saveTranslation(translation('a', 'm1'));
    expect(await backlogCounts()).toEqual({ segments: 2, translations: 1 });

    await clearBacklog('m1');
    expect(await backlogCounts()).toEqual({ segments: 1, translations: 0 });
    expect((await listSegments(10))[0]!.mediaKey).toBe('m2');
  });
});
