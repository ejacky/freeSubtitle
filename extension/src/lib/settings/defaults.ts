import type { ProviderConfig, Settings } from './schema';
import { REALTIME_ASR_MODEL } from '../asr/realtime';

const opencodeHeaders = { 'x-opencode-session': '{{sessionId}}' };

export const DEFAULT_TRANSLATION_PROVIDERS: ProviderConfig[] = [
  {
    id: 'opencode-deepseek',
    kind: 'openai-chat',
    label: 'OpenCode Go · DeepSeek V4.1 Flash',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    model: 'deepseek-v4.1-flash',
    apiKeyStorageKey: 'opencode-go',
    headers: opencodeHeaders,
    supportsTemperature: true,
    reasoningEffort: 'low',
    enabled: true,
  },
  {
    id: 'deepl',
    kind: 'deepl',
    label: 'DeepL',
    baseUrl: 'https://api-free.deepl.com',
    model: 'deepl',
    apiKeyStorageKey: 'deepl',
    validationProfile: 'mt',
    skipRefusalCheck: true,
    enabled: true,
  },
];

export const DEFAULT_ASR_PROVIDERS: ProviderConfig[] = [
  {
    id: 'groq-whisper',
    kind: 'openai-asr',
    label: 'Groq · Whisper Large v3 Turbo',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: REALTIME_ASR_MODEL,
    apiKeyStorageKey: 'groq',
    enabled: true,
  },
];

export const DEFAULT_SETTINGS: Settings = {
  version: 3,
  translationProvider: 'deepl',
  pipeline: { targetLang: 'zh-CN' },
  output: {
    layout: 'compact',
    fontScale: 1,
    position: 'bottom',
    opacity: 0.5,
    hideNative: true,
  },
  providers: {
    translation: DEFAULT_TRANSLATION_PROVIDERS,
    asr: DEFAULT_ASR_PROVIDERS,
    timeoutMs: 30000,
  },
  privacy: {
    consentAccepted: false,
  },
  cache: {
    enabled: true,
    ttlDays: 30,
    maxEntries: 20000,
  },
  ui: {
    autoPause: true,
  },
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** This build ignores 0.1.x settings; a hard reset is intentional. */
export function mergeSettings(stored: unknown): Settings {
  const base = clone(DEFAULT_SETTINGS);
  if (!stored || typeof stored !== 'object') return base;
  const s = stored as Partial<Settings>;
  if (s.version !== 3) return base;

  const merged: Settings = {
    ...base,
    ...s,
    // Deprecated field: provider choice is automatic now. Keep it normalised so
    // old settings still validate and round-trip.
    translationProvider: 'deepl',
    pipeline: { targetLang: 'zh-CN' },
    output: { ...base.output, ...(s.output ?? {}) },
    providers: {
      translation:
        Array.isArray(s.providers?.translation) && s.providers.translation.length > 0
          ? s.providers.translation
          : base.providers.translation,
      asr:
        Array.isArray(s.providers?.asr) && s.providers.asr.length > 0
          ? s.providers.asr
          : base.providers.asr,
      timeoutMs: s.providers?.timeoutMs ?? base.providers.timeoutMs,
    },
    privacy: { consentAccepted: Boolean(s.privacy?.consentAccepted) },
    cache: { ...base.cache, ...(s.cache ?? {}) },
    ui: { ...base.ui, ...(s.ui ?? {}) },
    version: 3,
  };

  const allowedIds = new Set(['opencode-deepseek', 'deepl']);
  const storedTranslation = new Map(
    merged.providers.translation
      .filter((p) => allowedIds.has(p.id))
      .map((p) => [p.id, p]),
  );
  merged.providers.translation = DEFAULT_TRANSLATION_PROVIDERS.map((defaults) => ({
    ...clone(defaults),
    ...(storedTranslation.get(defaults.id) ?? {}),
  }));
  merged.providers.asr = merged.providers.asr.filter((p) => p.id === 'groq-whisper');
  if (merged.providers.asr.length === 0) {
    merged.providers.asr = clone(DEFAULT_ASR_PROVIDERS);
  }
  merged.providers.asr[0]!.model = REALTIME_ASR_MODEL;
  return merged;
}
