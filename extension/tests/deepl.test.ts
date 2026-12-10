import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeepLProvider } from '../src/lib/providers/deepl';
import { collectChat } from '../src/lib/providers/types';
import type { ProviderConfig } from '../src/lib/settings/schema';

const config: ProviderConfig = {
  id: 'deepl',
  kind: 'deepl',
  label: 'DeepL',
  baseUrl: 'https://api-free.deepl.com',
  model: 'deepl',
  apiKeyStorageKey: 'deepl',
  enabled: true,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('DeepLProvider', () => {
  it('uses the free endpoint and sends form fields', async () => {
    const fetchMock = vi.fn(async () => json({ translations: [{ text: '你好' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = new DeepLProvider(config, 'free-key:fx');
    const { text } = await collectChat(provider, {
      messages: [{ role: 'user', content: 'wrong-message' }],
      sourceText: 'こんにちは',
      context: ['前一句'],
    });
    expect(text).toBe('你好');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api-free.deepl.com/v2/translate');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'DeepL-Auth-Key free-key:fx',
    );
    const form = new URLSearchParams(String(init.body));
    expect(form.get('text')).toBe('こんにちは');
    expect(form.get('source_lang')).toBe('JA');
    expect(form.get('target_lang')).toBe('ZH');
    expect(form.get('context')).toBe('前一句');
  });

  it('uses the pro endpoint for a normal key', async () => {
    const fetchMock = vi.fn(async () => json({ translations: [{ text: '你好' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = new DeepLProvider(config, 'pro-key');
    await collectChat(provider, { messages: [{ role: 'user', content: 'x' }] });
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.deepl.com/v2/translate');
  });

  it('maps quota/auth/rate errors', async () => {
    // 456 (monthly quota exhausted) is not recoverable by waiting a minute.
    for (const [status, kind] of [[456, 'config'], [403, 'auth'], [429, 'rate'], [500, 'transient']] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => json({ message: 'error' }, status)));
      const provider = new DeepLProvider(config, 'key');
      await expect(
        collectChat(provider, { messages: [{ role: 'user', content: 'x' }] }),
      ).rejects.toMatchObject({ kind });
    }
  });

  it('rejects empty translations', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ translations: [] })));
    const provider = new DeepLProvider(config, 'key');
    await expect(
      collectChat(provider, { messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toMatchObject({ kind: 'invalid' });
  });
});
