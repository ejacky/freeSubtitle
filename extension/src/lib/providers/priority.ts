import type { ProviderConfig } from '../settings/schema';

/**
 * Translation is not user-selectable: DeepL is preferred, OpenCode Go is the
 * automatic fallback. Keep this list as the single source of ordering.
 */
export const TRANSLATION_PRIORITY = ['deepl', 'opencode-deepseek'] as const;

function rank(id: string): number {
  const index = TRANSLATION_PRIORITY.indexOf(id as (typeof TRANSLATION_PRIORITY)[number]);
  return index === -1 ? TRANSLATION_PRIORITY.length : index;
}

/** Stable sort by priority; unknown providers keep their original order at the end. */
export function sortByTranslationPriority<T extends { config: ProviderConfig }>(list: T[]): T[] {
  return list
    .map((item, index) => ({ item, index }))
    .sort((a, b) => rank(a.item.config.id) - rank(b.item.config.id) || a.index - b.index)
    .map(({ item }) => item);
}
