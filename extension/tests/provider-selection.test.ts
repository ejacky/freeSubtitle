import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import { TranslationService } from '../src/lib/translate/service';
import { clearCache, resetDbForTests, setIdbFactory } from '../src/lib/translate/cache';

beforeEach(async () => {
  await resetDbForTests();
  setIdbFactory(indexedDB);
  await clearCache();
});

afterEach(() => vi.unstubAllGlobals());

describe('translation provider selection', () => {
  it('uses only the selected DeepL provider', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ translations: [{ text: '你好' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.translationProvider = 'deepl';
    const service = new TranslationService(settings, { deepl: 'key:fx' }, 'select-deepl');
    const result = await service.translateText('こんにちは', []);
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api-free.deepl.com/v2/translate');
    service.stop();
  });
});
