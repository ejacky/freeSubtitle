import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, mergeSettings } from '../src/lib/settings/defaults';

describe('mergeSettings', () => {
  it('normalizes to the only supported Japanese providers', () => {
    const merged = mergeSettings({
      pipeline: { mode: 'auto', sourceLang: 'auto' },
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
    expect(merged.pipeline.mode).toBe('audio');
    expect(merged.pipeline.sourceLang).toBe('ja');
    expect(merged.providers.translation).toHaveLength(1);
    expect(merged.providers.translation[0]?.id).toBe('opencode-deepseek');
    expect(merged.providers.asr).toHaveLength(1);
    expect(merged.providers.asr[0]?.id).toBe('groq-whisper');
  });

  it('fills missing fields', () => {
    const merged = mergeSettings({});
    expect(merged.pipeline.prefetchAheadSec).toBe(DEFAULT_SETTINGS.pipeline.prefetchAheadSec);
    expect(merged.ui.autoPause).toBe(true);
  });
});
