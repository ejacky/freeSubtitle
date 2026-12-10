import type { ProviderConfig, Settings } from '../settings/schema';
import type { Secrets } from '../settings/store';
import { secretFor } from '../settings/store';
import { DeepLProvider } from './deepl';
import { OpenAIChatProvider } from './openai-chat';
import { OpenAIAsrProvider } from './openai-asr';
import { sortByTranslationPriority } from './priority';
import type { AsrProvider, ChatProvider } from './types';

export interface ProviderBuild<T> {
  provider: T;
  config: ProviderConfig;
  skippedReason?: string;
}

export interface BuiltProviders {
  translation: ProviderBuild<ChatProvider>[];
  asr: ProviderBuild<AsrProvider>[];
}

function cloneConfig(p: ProviderConfig): ProviderConfig {
  return { ...p, headers: p.headers ? { ...p.headers } : undefined };
}

export function buildProviders(settings: Settings, secrets: Secrets): BuiltProviders {
  const translation: ProviderBuild<ChatProvider>[] = [];
  for (const raw of settings.providers.translation) {
    const cfg = cloneConfig(raw);
    const key = secretFor(cfg, secrets);
    const skippedReason = !cfg.enabled
      ? '已禁用'
      : cfg.apiKeyStorageKey && !key
        ? '缺少 API Key'
        : undefined;
    if (cfg.kind === 'openai-chat') {
      translation.push({ provider: new OpenAIChatProvider(cfg, key), config: cfg, skippedReason });
    } else if (cfg.kind === 'deepl') {
      translation.push({ provider: new DeepLProvider(cfg, key), config: cfg, skippedReason });
    }
  }

  const asr: ProviderBuild<AsrProvider>[] = [];
  for (const raw of settings.providers.asr) {
    const cfg = cloneConfig(raw);
    const key = secretFor(cfg, secrets);
    const skippedReason = !cfg.enabled
      ? '已禁用'
      : cfg.apiKeyStorageKey && !key
        ? '缺少 API Key'
        : undefined;
    if (cfg.kind === 'openai-asr') {
      asr.push({ provider: new OpenAIAsrProvider(cfg, key), config: cfg, skippedReason });
    }
  }

  return { translation, asr };
}

export function findProvider(settings: Settings, id: string): ProviderConfig | undefined {
  return [...settings.providers.translation, ...settings.providers.asr].find((p) => p.id === id);
}

/** Model string of the provider the automatic chain would pick first (diagnostics). */
export function firstAvailableTranslationModel(
  settings: Settings,
  secrets: Secrets,
): string | undefined {
  const usable = buildProviders(settings, secrets).translation.filter((b) => !b.skippedReason);
  return sortByTranslationPriority(usable)[0]?.config.model;
}
