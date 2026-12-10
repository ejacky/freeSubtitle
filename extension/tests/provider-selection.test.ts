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

const deeplOk = () =>
  new Response(JSON.stringify({ translations: [{ text: '你好' }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const opencodeOk = () =>
  new Response(JSON.stringify({ choices: [{ message: { content: '你好' } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

function urlOf(call: unknown): string {
  return (call as [string, RequestInit])[0];
}

describe('translation provider auto-selection', () => {
  it('uses DeepL first when its key exists', async () => {
    const fetchMock = vi.fn(async () => deeplOk());
    vi.stubGlobal('fetch', fetchMock);
    const service = new TranslationService(
      structuredClone(DEFAULT_SETTINGS),
      { deepl: 'key:fx', 'opencode-go': 'key' },
      'auto-deepl',
    );
    const result = await service.translateText('こんにちは', []);
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchMock.mock.calls[0])).toBe('https://api-free.deepl.com/v2/translate');
    service.stop();
  });

  it('falls back to OpenCode when the DeepL key is missing', async () => {
    const fetchMock = vi.fn(async () => opencodeOk());
    vi.stubGlobal('fetch', fetchMock);
    const service = new TranslationService(
      structuredClone(DEFAULT_SETTINGS),
      { 'opencode-go': 'key' },
      'auto-opencode',
    );
    const result = await service.translateText('こんにちは', []);
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    expect(urlOf(fetchMock.mock.calls[0])).toContain('opencode.ai');
    service.stop();
  });

  it('falls back to OpenCode when DeepL fails at runtime', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('deepl')) {
        return new Response(JSON.stringify({ message: 'bad key' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return opencodeOk();
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new TranslationService(
      structuredClone(DEFAULT_SETTINGS),
      { deepl: 'key:fx', 'opencode-go': 'key' },
      'auto-fallback',
    );
    const result = await service.translateText('こんにちは', []);
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(urlOf(fetchMock.mock.calls.at(-1))).toContain('opencode.ai');
    service.stop();
  });

  it('falls back to OpenCode when DeepL times out', async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('deepl')) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
      }
      return opencodeOk();
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new TranslationService(
      structuredClone(DEFAULT_SETTINGS),
      { deepl: 'key:fx', 'opencode-go': 'key' },
      'auto-timeout',
    );
    const result = await service.translateText('こんにちは', [], { timeoutMs: 150 });
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    expect(urlOf(fetchMock.mock.calls.at(-1))).toContain('opencode.ai');
    service.stop();
  });

  it('fails without calling any provider when both keys are missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new TranslationService(structuredClone(DEFAULT_SETTINGS), {}, 'auto-none');
    const result = await service.translateText('こんにちは', []);
    expect(result.status).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(service.hasUsableTranslation()).toBe(false);
    service.stop();
  });

  it('ignores the deprecated selected-provider setting', async () => {
    const fetchMock = vi.fn(async () => deeplOk());
    vi.stubGlobal('fetch', fetchMock);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.translationProvider = 'opencode-deepseek';
    const service = new TranslationService(
      settings,
      { deepl: 'key:fx', 'opencode-go': 'key' },
      'auto-ignore-selection',
    );
    const result = await service.translateText('こんにちは', []);
    expect(result).toMatchObject({ zh: '你好', status: 'ok' });
    expect(urlOf(fetchMock.mock.calls[0])).toBe('https://api-free.deepl.com/v2/translate');
    service.stop();
  });

  it('shares the text cache across provider settings (switching never re-translates)', async () => {
    const fetchMock = vi.fn(async () => deeplOk());
    vi.stubGlobal('fetch', fetchMock);
    const first = structuredClone(DEFAULT_SETTINGS);
    first.translationProvider = 'deepl';
    const a = new TranslationService(first, { deepl: 'key:fx' }, 'cache-a');
    expect((await a.translateText('ありがとう', [])).status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    a.stop();

    const second = structuredClone(DEFAULT_SETTINGS);
    second.translationProvider = 'opencode-deepseek';
    const b = new TranslationService(second, { deepl: 'key:fx' }, 'cache-b');
    expect((await b.translateText('ありがとう', [])).status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1); // served from the shared cache
    b.stop();
  });

  it('reports the live chain from getProviderStatuses', () => {
    const service = new TranslationService(
      structuredClone(DEFAULT_SETTINGS),
      { deepl: 'key:fx' },
      'auto-status',
    );
    const statuses = service.getProviderStatuses();
    expect(statuses.map((status) => status.id)).toEqual(['opencode-deepseek', 'deepl', 'groq-whisper']);
    expect(statuses.find((status) => status.id === 'deepl')?.ok).toBeNull();
    service.stop();
  });
});
