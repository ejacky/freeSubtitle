import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  cacheCount,
  clearCache,
  getCached,
  pruneCache,
  putCached,
  resetDbForTests,
  setIdbFactory,
} from '../src/lib/translate/cache';

beforeEach(async () => {
  await resetDbForTests();
  setIdbFactory(indexedDB);
  await clearCache();
});

describe('translation cache', () => {
  it('stores and reads a translation', async () => {
    await putCached('k1', '你好', 'opencode', 10, 30, 1);
    expect(await cacheCount()).toBe(1);
    const hit = await getCached('k1', 30);
    expect(hit?.zh).toBe('你好');
  });

  it('prunes by maxEntries and keeps the most recently used', async () => {
    await putCached('old', '旧', 'p', 2, 30, 1);
    await new Promise((r) => setTimeout(r, 5));
    await putCached('new', '新', 'p', 2, 30, 1);
    await getCached('old', 30);
    await putCached('newer', '更新', 'p', 2, 30, 1);
    await pruneCache(2, 30, 1);
    expect(await cacheCount()).toBeLessThanOrEqual(2);
    expect(await getCached('old', 30)).not.toBeNull();
  });
});
