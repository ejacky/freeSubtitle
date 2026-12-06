import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import { TranslationService } from '../src/lib/translate/service';
import { cacheCount, clearCache, resetDbForTests, setIdbFactory } from '../src/lib/translate/cache';

function emptySse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

beforeEach(async () => {
  await resetDbForTests();
  setIdbFactory(indexedDB);
  await clearCache();
});

afterEach(() => vi.unstubAllGlobals());

describe('empty translation response', () => {
  it('retries once and does not write a successful cache entry', async () => {
    const fetchMock = vi.fn(async () => emptySse());
    vi.stubGlobal('fetch', fetchMock);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.translationProvider = 'opencode-deepseek';
    const service = new TranslationService(
      settings,
      { 'opencode-go': 'key' },
      'empty-test',
    );
    const result = await service.translateText('こんにちは', []);
    expect(result.status).toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await cacheCount()).toBe(0);
    service.stop();
  });
});
