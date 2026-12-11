import type { Cue } from '../../types';
import { sleep } from '../retry';
import type { ProviderBuild } from '../providers/registry';
import { buildProviders } from '../providers/registry';
import { sortByTranslationPriority } from '../providers/priority';
import type {
  AsrProvider,
  ChatMessage,
  ChatMeta,
  ChatProvider,
  ChatUsage,
} from '../providers/types';
import { collectChat, isRetryable, ProviderError as PE } from '../providers/types';
import type { ProviderConfig, Settings } from '../settings/schema';
import type { Secrets } from '../settings/store';
import { stripThinkBlocks } from '../text';
import { log } from '../log';
import { getCached, makeCacheKey, putCached } from './cache';
import { ProviderHealthStore } from './health';
import { parseTranslations } from './parse';
import { buildSingleMessages, PROMPT_VERSION } from './prompt';
import { isRefusal, looksLikeRefusalText } from './refusal';
import { LLM_PROFILE, MT_PROFILE, validateBatch, type ValidationProfile } from './validate';
import { providerShare } from './budget';

export interface TranslatedResult {
  zh: string;
  provider?: string;
  status: 'ok' | 'failed' | 'source';
}

export interface AsrTranscription {
  text: string;
  language?: string;
  provider: string;
}

export interface TranslationUsage {
  inputTokens: number;
  outputTokens: number;
  lastLatencyMs: number;
}

interface RawShape {
  length: number;
  lines: number;
  numbered: boolean;
  jsonValid: boolean;
  sourceChars?: number;
  targetChars?: number;
  ratio?: number;
  profile?: 'llm' | 'mt';
}

class BatchFailure extends Error {
  constructor(
    readonly policy: boolean,
    message: string,
    readonly rawShape?: RawShape,
  ) {
    super(message);
    this.name = 'BatchFailure';
  }
}

/**
 * Per-video translation/ASR service. It owns the provider chain, circuit
 * breakers, cache, and the "switch to local after repeated refusals" policy.
 */
export class TranslationService {
  private built;
  private health = new ProviderHealthStore();
  private sessionAbort = new AbortController();
  private policyFailures = 0;
  private blocked = new Set<string>(); // `${cueId}|${providerId}`
  private usage: TranslationUsage = { inputTokens: 0, outputTokens: 0, lastLatencyMs: 0 };

  constructor(
    private settings: Settings,
    private secrets: Secrets,
    private readonly sessionId: string,
  ) {
    this.built = buildProviders(settings, secrets);
  }

  updateSettings(settings: Settings, secrets: Secrets): void {
    this.settings = settings;
    this.secrets = secrets;
    this.built = buildProviders(settings, secrets);
  }

  stop(): void {
    this.sessionAbort.abort();
  }

  getUsage(): TranslationUsage {
    return { ...this.usage };
  }

  getPolicyFailures(): number {
    return this.policyFailures;
  }

  getProviderStatuses(): Array<{
    id: string;
    label: string;
    kind: string;
    ok: boolean | null;
    cooldownUntil?: number;
    lastError?: string;
    skippedReason?: string;
  }> {
    const all: ProviderBuild<ChatProvider | AsrProvider>[] = [
      ...this.built.translation,
      ...this.built.asr,
    ];
    return all.map((b) => {
      const snap = this.health.snapshot(b.config.id);
      return {
        id: b.config.id,
        label: b.config.label,
        kind: b.config.kind,
        ok: b.skippedReason ? false : snap.ok,
        cooldownUntil: snap.cooldownUntil,
        lastError: b.skippedReason ?? snap.lastError,
        skippedReason: b.skippedReason,
      };
    });
  }

  /* ------------------------------------------------------------------ */
  /* Translation                                                        */
  /* ------------------------------------------------------------------ */

  async translateText(
    text: string,
    context: string[],
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TranslatedResult> {
    const cached = await this.cached(text, context);
    if (cached) return { zh: cached.zh, provider: cached.provider, status: 'ok' };

    // Live segments must have unique ids; otherwise one policy refusal would
    // put the provider in the per-cue blocked set for every future live line.
    const id = `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const deadline = Date.now() + (opts?.timeoutMs ?? this.settings.providers.timeoutMs);
    const one = await this.translateOne({ id, start: 0, end: 0, text }, context, { ...opts, deadline });
    return one ?? { zh: '', status: 'failed' };
  }

  /** True when at least one translation provider is configured and not cooling down. */
  hasUsableTranslation(): boolean {
    return this.orderedChat().length > 0;
  }

  private async translateOne(
    cue: Cue,
    context: string[],
    opts?: { signal?: AbortSignal; timeoutMs?: number; deadline?: number },
  ): Promise<TranslatedResult | null> {
    const cached = await this.cached(cue.text, context);
    if (cached) return { zh: cached.zh, provider: cached.provider, status: 'ok' };

    const chain = this.orderedChat();
    for (let index = 0; index < chain.length; index++) {
      const build = chain[index]!;
      const blockKey = `${cue.id}|${build.config.id}`;
      if (this.blocked.has(blockKey)) continue;
      const remaining = opts?.deadline !== undefined ? opts.deadline - Date.now() : opts?.timeoutMs;
      if (remaining !== undefined && remaining <= 0) break;
      // Reserve a full floor for every fallback: the preferred provider must not
      // starve the next one (previously an even split gave DeepL 2.5s of 5s).
      const share =
        remaining !== undefined ? providerShare(remaining, chain.length, index) : undefined;

      try {
        const { messages } = buildSingleMessages(cue.text, context);
        const profile: ValidationProfile =
          build.config.validationProfile === 'mt' ? MT_PROFILE : LLM_PROFILE;
        for (let attempt = 0; attempt < 2; attempt++) {
          // Never give a retry more than the request actually has left.
          const attemptBudget =
            opts?.deadline !== undefined
              ? Math.min(share ?? Number.POSITIVE_INFINITY, opts.deadline - Date.now())
              : share;
          if (attemptBudget !== undefined && attemptBudget <= 0) break;
          const startedAt = Date.now();
          const { text, usage } = await this.callChat(build, messages, 1200, {
            sourceText: cue.text,
            context,
            signal: opts?.signal,
            timeoutMs: attemptBudget,
          });
          this.addUsage(usage, Date.now() - startedAt);
          const cleaned = stripThinkBlocks(text);
          const parsed = parseTranslations(cleaned, { singleLine: true });
          const validation = validateBatch(
            [cue.text],
            parsed,
            this.settings.pipeline.targetLang,
            profile,
          );
          const rawShape = shapeOf(
            cleaned,
            parsed,
            cue.text,
            build.config.validationProfile === 'mt' ? 'mt' : 'llm',
          );
          if (!build.config.skipRefusalCheck && isRefusal(text, parsed, 1, cue.text)) {
            throw new BatchFailure(true, '模型拒绝翻译', rawShape);
          }
          if (!validation.ok || !validation.translations[0]) {
            if (attempt === 0) {
              log('warn', 'provider.validation_retry', {
                id: build.config.id,
                message: validation.reasons.join('；') || '译文校验失败',
                rawShape,
              });
              continue;
            }
            throw new BatchFailure(
              false,
              validation.reasons.join('；') || '译文校验失败',
              rawShape,
            );
          }
          const zh = validation.translations[0]!;
          await this.store(cue.text, context, zh, build.config.id);
          this.health.recordSuccess(build.config.id);
          return { zh, provider: build.config.id, status: 'ok' };
        }
        throw new BatchFailure(false, '译文校验失败');
      } catch (err) {
        this.noteFailure(build.config, err, [cue]);
        // Only a caller/session cancellation stops the chain; a provider-side
        // timeout must fall through to the next provider.
        if (err instanceof PE && err.kind === 'aborted') {
          const canceled = Boolean(opts?.signal?.aborted) || this.sessionAbort.signal.aborted;
          if (canceled) return null;
        }
      }
    }
    return null;
  }

  private orderedChat(): ProviderBuild<ChatProvider>[] {
    // Automatic chain: DeepL first, OpenCode Go as the fallback. A missing key
    // shows up as skippedReason, a failing provider as a health cooldown.
    const usable = this.built.translation.filter(
      (b) => !b.skippedReason && this.health.isAvailable(b.config.id),
    );
    return sortByTranslationPriority(usable);
  }

  private noteFailure(config: ProviderConfig, err: unknown, cues: Cue[]): void {
    log('warn', 'provider.failure', {
      id: config.id,
      kind: err instanceof PE ? err.kind : err instanceof BatchFailure ? 'batch' : 'unknown',
      message: String(err instanceof Error ? err.message : err).slice(0, 240),
      rawShape: err instanceof BatchFailure ? err.rawShape : undefined,
    });
    if (err instanceof PE) {
      this.health.recordFailure(config.id, err.kind, err.message, err.retryAfterMs);
      if (err.kind === 'aborted') return;
      return;
    }
    if (err instanceof BatchFailure) {
      if (err.policy) {
        this.health.recordFailure(config.id, 'policy', err.message);
        this.policyFailures++;
        for (const cue of cues) this.blocked.add(`${cue.id}|${config.id}`);
      } else {
        this.health.recordFailure(config.id, 'invalid', err.message);
      }
      return;
    }
    this.health.recordFailure(config.id, 'transient', String(err));
  }

  private async callChat(
    build: ProviderBuild<ChatProvider>,
    messages: ChatMessage[],
    maxTokens: number,
    extra?: {
      sourceText?: string;
      context?: string[];
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<{ text: string; usage?: ChatUsage; meta: ChatMeta }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (extra?.signal?.aborted) {
        throw new PE('aborted', '请求已取消');
      }
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        extra?.timeoutMs ?? this.settings.providers.timeoutMs,
      );
      const onSessionAbort = () => controller.abort();
      this.sessionAbort.signal.addEventListener('abort', onSessionAbort, { once: true });
      const onCallerAbort = () => controller.abort();
      extra?.signal?.addEventListener('abort', onCallerAbort, { once: true });
      try {
        const result = await collectChat(build.provider, {
          messages,
          maxTokens,
          sessionId: this.sessionId,
          signal: controller.signal,
          sourceText: extra?.sourceText,
          context: extra?.context,
        });
        const cleaned = stripThinkBlocks(result.text);
        const meta: ChatMeta = {
          ...result.meta,
          rawLengthBeforeStrip: result.text.length,
          rawLengthAfterStrip: cleaned.trim().length,
          hasThinkBlock: /<think(?:ing)?>/i.test(result.text),
        };
        if (!cleaned.trim()) {
          log('warn', 'provider.empty_response', {
            id: build.config.id,
            attempt,
            finishReason: meta.finishReason,
            contentChars: meta.contentChars,
            reasoningChars: meta.reasoningChars,
            deltaCount: meta.deltaCount,
            rawLengthBeforeStrip: meta.rawLengthBeforeStrip,
            rawLengthAfterStrip: meta.rawLengthAfterStrip,
            hasThinkBlock: meta.hasThinkBlock,
          });
          throw new PE('transient', '模型返回空内容', {
            providerId: build.config.id,
            detail: JSON.stringify(meta),
          });
        }
        this.health.recordSuccess(build.config.id);
        return { text: result.text, usage: result.usage, meta };
      } catch (err) {
        lastError = err;
        if (err instanceof PE && (err.kind === 'aborted' || !isRetryable(err))) throw err;
        if (attempt === 0) {
          await sleep(400 + Math.floor(Math.random() * 200), this.sessionAbort.signal).catch(
            () => undefined,
          );
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timeout);
        this.sessionAbort.signal.removeEventListener('abort', onSessionAbort);
        extra?.signal?.removeEventListener('abort', onCallerAbort);
      }
    }
    throw lastError;
  }

  /* ------------------------------------------------------------------ */
  /* ASR                                                                */
  /* ------------------------------------------------------------------ */

  async transcribe(
    wav: ArrayBuffer,
    opts: { language?: string; prompt?: string; signal?: AbortSignal },
  ): Promise<AsrTranscription | null> {
    const chain = this.built.asr.filter((b) => !b.skippedReason && this.health.isAvailable(b.config.id));
    for (const build of chain) {
      try {
        const startedAt = Date.now();
        const result = await this.callAsr(build, wav, opts);
        this.health.recordSuccess(build.config.id);
        this.usage.lastLatencyMs = Date.now() - startedAt;
        if (result.text.trim()) {
          return { text: result.text.trim(), language: result.language, provider: build.config.id };
        }
      } catch (err) {
        log('warn', 'asr.failure', {
          id: build.config.id,
          message: String(err instanceof Error ? err.message : err).slice(0, 240),
        });
        if (err instanceof PE) {
          this.health.recordFailure(build.config.id, err.kind, err.message, err.retryAfterMs);
          if (err.kind === 'aborted') return null;
        } else {
          this.health.recordFailure(build.config.id, 'transient', String(err));
        }
      }
    }
    return null;
  }

  private async callAsr(
    build: ProviderBuild<AsrProvider>,
    wav: ArrayBuffer,
    opts: { language?: string; prompt?: string; signal?: AbortSignal },
  ) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.max(60_000, this.settings.providers.timeoutMs));
      const onSessionAbort = () => controller.abort();
      const onItemAbort = () => controller.abort();
      this.sessionAbort.signal.addEventListener('abort', onSessionAbort, { once: true });
      if (opts.signal?.aborted) controller.abort();
      else opts.signal?.addEventListener('abort', onItemAbort, { once: true });
      try {
        return await build.provider.transcribe({
          wav,
          language: opts.language,
          prompt: opts.prompt,
          signal: controller.signal,
        });
      } catch (err) {
        lastError = err;
        if (err instanceof PE && (err.kind === 'aborted' || !isRetryable(err))) throw err;
        if (attempt === 0) {
          await sleep(500, this.sessionAbort.signal).catch(() => undefined);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timeout);
        this.sessionAbort.signal.removeEventListener('abort', onSessionAbort);
        opts.signal?.removeEventListener('abort', onItemAbort);
      }
    }
    throw lastError;
  }

  /* ------------------------------------------------------------------ */
  /* Cache / usage                                                      */
  /* ------------------------------------------------------------------ */

  private async cached(
    text: string,
    context: string[],
  ): Promise<{ zh: string; provider?: string } | null> {
    if (!this.settings.cache.enabled) return null;
    const key = await makeCacheKey({
      version: PROMPT_VERSION,
      // Cache namespace is provider-agnostic: the chain may answer with either
      // provider, and switching must not invalidate previously translated text.
      provider: 'auto',
      targetLang: this.settings.pipeline.targetLang,
      source: text,
      context,
    });
    return getCached(key, this.settings.cache.ttlDays);
  }

  private async store(
    text: string,
    context: string[],
    zh: string,
    provider: string,
  ): Promise<void> {
    if (!this.settings.cache.enabled) return;
    const key = await makeCacheKey({
      version: PROMPT_VERSION,
      provider: 'auto',
      targetLang: this.settings.pipeline.targetLang,
      source: text,
      context,
    });
    await putCached(
      key,
      zh,
      provider,
      this.settings.cache.maxEntries,
      this.settings.cache.ttlDays,
      PROMPT_VERSION,
    );
  }

  private addUsage(usage: ChatUsage | undefined, latencyMs: number): void {
    this.usage.lastLatencyMs = latencyMs;
    if (!usage) return;
    this.usage.inputTokens += usage.inputTokens ?? 0;
    this.usage.outputTokens += usage.outputTokens ?? 0;
  }

  static isRefusalText(text: string): boolean {
    return looksLikeRefusalText(text);
  }
}

function shapeOf(
  cleaned: string,
  parsed: { jsonValid: boolean; byIndex: Map<number, string> },
  source: string,
  profile: 'llm' | 'mt',
): RawShape {
  const target = parsed.byIndex.get(1) ?? cleaned;
  const sourceCompact = source.replace(/\s+/g, '');
  const targetCompact = target.replace(/\s+/g, '');
  return {
    length: cleaned.length,
    lines: cleaned ? cleaned.split('\n').length : 0,
    numbered: /^\s*\d+\s*[.、):：-]/m.test(cleaned),
    jsonValid: parsed.jsonValid,
    sourceChars: sourceCompact.length,
    targetChars: targetCompact.length,
    ratio: targetCompact.length / Math.max(1, sourceCompact.length),
    profile,
  };
}
