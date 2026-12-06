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

  it('defaults to DeepL and fails without a DeepL key', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new TranslationService(structuredClone(DEFAULT_SETTINGS), {}, 'no-key');
    const result = await service.translateText('こんにちは', []);
    expect(result.status).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();
    service.stop();
  });

  it('uses the default DeepL provider when its key exists', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ translations: [{ text: '你好' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const service = new TranslationService(
      structuredClone(DEFAULT_SETTINGS),
      { deepl: 'key:fx' },
      'default-deepl',
    );
    const result = await service.translateText('こんにちは', []);
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    service.stop();
  });

  it('uses only OpenCode when explicitly selected', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '你好' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.translationProvider = 'opencode-deepseek';
    const service = new TranslationService(
      settings,
      { 'opencode-go': 'key' },
      'select-opencode',
    );
    const result = await service.translateText('こんにちは', []);
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('opencode.ai');
    service.stop();
  });
});
