import { describe, expect, it } from 'vitest';
import {
  TRANSLATION_PRIORITY,
  sortByTranslationPriority,
} from '../src/lib/providers/priority';
import type { ProviderConfig } from '../src/lib/settings/schema';

function item(id: string): { config: ProviderConfig } {
  return { config: { id } as ProviderConfig };
}

describe('translation provider priority', () => {
  it('puts DeepL ahead of OpenCode Go', () => {
    const sorted = sortByTranslationPriority([item('opencode-deepseek'), item('deepl')]);
    expect(sorted.map((entry) => entry.config.id)).toEqual(['deepl', 'opencode-deepseek']);
    expect(TRANSLATION_PRIORITY[0]).toBe('deepl');
  });

  it('keeps unknown providers last, in their original order', () => {
    const sorted = sortByTranslationPriority([
      item('vendor-a'),
      item('opencode-deepseek'),
      item('deepl'),
      item('vendor-b'),
    ]);
    expect(sorted.map((entry) => entry.config.id)).toEqual([
      'deepl',
      'opencode-deepseek',
      'vendor-a',
      'vendor-b',
    ]);
  });

  it('is stable when ids repeat', () => {
    const sorted = sortByTranslationPriority([item('deepl'), item('deepl')]);
    expect(sorted).toHaveLength(2);
  });
});
