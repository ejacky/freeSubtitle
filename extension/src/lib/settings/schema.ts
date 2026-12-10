import type { Layout } from '../../types';

export type ProviderKind = 'openai-chat' | 'openai-asr' | 'deepl';

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string;
  model: string;
  /** Name of the secret in chrome.storage.local `secrets`. */
  apiKeyStorageKey?: string;
  /** Static headers; `{{sessionId}}` is replaced per video session. */
  headers?: Record<string, string>;
  supportsTemperature?: boolean;
  /** DeepL is dedicated MT; do not apply the LLM meta-refusal filter. */
  skipRefusalCheck?: boolean;
  /** Translation validation profile. Default is llm. */
  validationProfile?: 'llm' | 'mt';
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  extraBody?: Record<string, unknown>;
  enabled: boolean;
}

export interface Settings {
  version: 3;
  /** @deprecated 翻译服务自动选择（DeepL 优先，回落 OpenCode Go）；字段仅保留读写兼容。 */
  translationProvider: 'opencode-deepseek' | 'deepl';
  pipeline: {
    targetLang: 'zh-CN';
  };
  output: {
    layout: Layout;
    fontScale: number;
    position: 'bottom' | 'top';
    opacity: number;
    hideNative: boolean;
  };
  providers: {
    translation: ProviderConfig[];
    asr: ProviderConfig[];
    timeoutMs: number;
  };
  privacy: {
    consentAccepted: boolean;
  };
  cache: {
    enabled: boolean;
    ttlDays: number;
    maxEntries: number;
  };
  ui: {
    autoPause: boolean;
  };
}
