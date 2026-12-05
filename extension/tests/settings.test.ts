import { describe, expect, it } from 'vitest';
import { mergeSettings } from '../src/lib/settings/defaults';

describe('mergeSettings', () => {
  it('normalizes to the only supported Japanese providers', () => {
    const merged = mergeSettings({
      version: 2,
      providers: {
        translation: [
          {
            id: 'custom',
            kind: 'openai-chat',
            label: 'Custom',
            baseUrl: 'https://example.test/v1',
            model: 'x',
            enabled: true,
          },
        ],
        asr: [
          {
            id: 'openai-whisper',
            kind: 'openai-asr',
            label: 'OpenAI',
            baseUrl: 'https://api.openai.com/v1',
            model: 'whisper-1',
            enabled: true,
          },
        ],
      },
    });
    expect(merged.pipeline.targetLang).toBe('zh-CN');
    expect(merged.translationProvider).toBe('opencode-deepseek');
    expect(merged.providers.translation.map((p) => p.id)).toEqual([
      'opencode-deepseek',
      'deepl',
    ]);
    expect(merged.providers.asr).toHaveLength(1);
    expect(merged.providers.asr[0]?.id).toBe('groq-whisper');
  });

  it('fills missing fields', () => {
    const merged = mergeSettings({});
    expect(merged.version).toBe(2);
    expect(merged.output.layout).toBe('compact');
    expect(merged.output.opacity).toBe(0.5);
    expect(merged.ui.autoPause).toBe(true);
  });

  it('keeps both translation providers and the selected DeepL provider', () => {
    const merged = mergeSettings({
      version: 2,
      translationProvider: 'deepl',
      providers: {
        translation: [
          {
            id: 'deepl',
            kind: 'deepl',
            label: 'DeepL',
            baseUrl: 'https://api.deepl.com',
            model: 'deepl',
            apiKeyStorageKey: 'deepl',
            enabled: true,
          },
        ],
        asr: [],
      },
    });
    expect(merged.translationProvider).toBe('deepl');
    expect(merged.providers.translation.map((p) => p.id)).toEqual([
      'opencode-deepseek',
      'deepl',
    ]);
    expect(merged.providers.translation.find((p) => p.id === 'deepl')?.baseUrl).toBe(
      'https://api.deepl.com',
    );
  });
});
