import { describe, expect, it } from 'vitest';
import { mergeSettings } from '../src/lib/settings/defaults';

describe('mergeSettings', () => {
  it('normalizes to the supported providers and defaults to DeepL', () => {
    const merged = mergeSettings({
      version: 3,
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
    expect(merged.translationProvider).toBe('deepl');
    expect(merged.providers.translation.map((p) => p.id)).toEqual([
      'opencode-deepseek',
      'deepl',
    ]);
    expect(merged.providers.asr).toHaveLength(1);
    expect(merged.providers.asr[0]?.id).toBe('groq-whisper');
    expect(merged.providers.asr[0]?.model).toBe('whisper-large-v3-turbo');
  });

  it('fills missing fields', () => {
    const merged = mergeSettings({});
    expect(merged.version).toBe(3);
    expect(merged.translationProvider).toBe('deepl');
    expect(merged.output.layout).toBe('compact');
    expect(merged.output.opacity).toBe(0.5);
    expect('asr' in merged).toBe(false);
  });

  it('still loads a settings object that carries the removed ui.autoPause', () => {
    const base = mergeSettings({});
    const stored = { ...base, ui: { autoPause: false } };
    const merged = mergeSettings(stored);
    expect(merged.version).toBe(3);
    expect(merged.output.layout).toBe('compact');
    expect(merged.providers.translation.length).toBeGreaterThan(0);
  });

  it('resets old settings instead of migrating them', () => {
    const merged = mergeSettings({ version: 2, translationProvider: 'opencode-deepseek' });
    expect(merged.version).toBe(3);
    expect(merged.translationProvider).toBe('deepl');
  });

  it('keeps both translation providers and the selected DeepL provider', () => {
    const merged = mergeSettings({
      version: 3,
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
