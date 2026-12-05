import type { ProviderConfig, Settings } from './schema';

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
];

export const DEFAULT_ASR_PROVIDERS: ProviderConfig[] = [
  {
    id: 'groq-whisper',
    kind: 'openai-asr',
    label: 'Groq · Whisper Large v3 Turbo',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3-turbo',
    apiKeyStorageKey: 'groq',
    enabled: true,
  },
];

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  pipeline: {
    mode: 'audio',
    targetLang: 'zh-CN',
    sourceLang: 'ja',
    prefetchAheadSec: 120,
    maxConcurrent: 2,
    glossary: '',
  },
  output: {
    layout: 'bilingual',
    fontScale: 1,
    position: 'bottom',
    opacity: 0.56,
    hideNative: true,
  },
  providers: {
    translation: DEFAULT_TRANSLATION_PROVIDERS,
    asr: DEFAULT_ASR_PROVIDERS,
    timeoutMs: 30000,
    maxTokensPerHour: 50000,
  },
  contentPolicy: {
    mode: 'faithful',
    localFirst: false,
    switchToLocalAfter: 3,
    showOriginalOnFail: true,
  },
  local: {
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'qwen2.5:3b-instruct',
    whisperBaseUrl: 'http://127.0.0.1:8787',
    whisperModel: 'base',
    threads: 4,
  },
  privacy: {
    consentAccepted: false,
    sendAudioToCloud: true,
    debugText: false,
  },
  cache: {
    enabled: true,
    ttlDays: 30,
    maxEntries: 20000,
  },
  ui: {
    showStatus: true,
    autoPause: true,
  },
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Deep-merge a stored object over defaults, preserving array order from storage. */
export function mergeSettings(stored: unknown): Settings {
  const base = clone(DEFAULT_SETTINGS);
  if (!stored || typeof stored !== 'object') return base;
  const s = stored as Partial<Settings>;

  const merged: Settings = {
    ...base,
    ...s,
    pipeline: { ...base.pipeline, ...(s.pipeline ?? {}) },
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
      maxTokensPerHour: s.providers?.maxTokensPerHour ?? base.providers.maxTokensPerHour,
    },
    contentPolicy: { ...base.contentPolicy, ...(s.contentPolicy ?? {}) },
    local: { ...base.local, ...(s.local ?? {}) },
    privacy: { ...base.privacy, ...(s.privacy ?? {}) },
    cache: { ...base.cache, ...(s.cache ?? {}) },
    ui: { ...base.ui, ...(s.ui ?? {}) },
    version: 1,
  };

  // Keep local endpoints in sync with the dedicated local settings block.
  merged.providers.translation = merged.providers.translation.map((p) =>
    p.kind === 'ollama-native'
      ? {
          ...p,
          baseUrl: merged.local.ollamaBaseUrl,
          model: merged.local.ollamaModel,
        }
      : p,
  );
  merged.providers.asr = merged.providers.asr.map((p) =>
    p.kind === 'local-whisper'
      ? {
          ...p,
          baseUrl: `${merged.local.whisperBaseUrl.replace(/\/+$/, '')}/v1`,
          model: merged.local.whisperModel,
        }
      : p,
  );

  // This build only supports one Japanese ASR and one OpenCode Go provider.
  merged.providers.translation = merged.providers.translation.filter(
    (p) => p.id === 'opencode-deepseek',
  );
  if (merged.providers.translation.length === 0) {
    merged.providers.translation = clone(DEFAULT_TRANSLATION_PROVIDERS);
  }
  merged.providers.asr = merged.providers.asr.filter((p) => p.id === 'groq-whisper');
  if (merged.providers.asr.length === 0) {
    merged.providers.asr = clone(DEFAULT_ASR_PROVIDERS);
  }
  merged.pipeline.mode = 'audio';
  merged.pipeline.sourceLang = 'ja';
  merged.pipeline.targetLang = 'zh-CN';

  return merged;
}
