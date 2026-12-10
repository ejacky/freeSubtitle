import type { ProviderConfig } from '../settings/schema';
import { log } from '../log';
import {
  ProviderError,
  type ChatDelta,
  type ChatProvider,
  type ChatRequest,
} from './types';

/**
 * DeepL text translation API. This is not an OpenAI-style chat model; it only
 * consumes the current source line and optional context.
 */
export class DeepLProvider implements ChatProvider {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly cfg: ProviderConfig,
    private readonly apiKey?: string,
  ) {
    this.id = cfg.id;
    this.label = cfg.label;
  }

  async *chat(req: ChatRequest): AsyncGenerator<ChatDelta> {
    if (!this.apiKey) {
      throw new ProviderError('auth', '缺少 DeepL API Key', { providerId: this.id });
    }
    const sourceText = req.sourceText;
    const source = (sourceText ?? lastUserMessage(req.messages)).trim();
    if (!source) throw new ProviderError('invalid', 'DeepL 没有收到原文', { providerId: this.id });

    const form = new URLSearchParams();
    form.set('text', source);
    form.set('source_lang', 'JA');
    form.set('target_lang', 'ZH');
    const context = (req.context ?? []).filter((line) => line.trim()).slice(-1)[0];
    if (context) form.set('context', context.slice(0, 2000));
    log('debug', 'deepl.request', {
      sourceTextPresent: Boolean(sourceText),
      usedLastUserFallback: !sourceText,
      sourceTextLength: source.length,
      formTextLength: source.length,
      contextPresent: Boolean(context),
      contextLength: context?.length ?? 0,
      sourceChars: source.replace(/\s+/g, '').length,
    });

    let res: Response;
    try {
      res = await fetch(this.endpoint(), {
        method: 'POST',
        headers: {
          Authorization: `DeepL-Auth-Key ${this.apiKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'freeSubtitle/0.2.4',
        },
        body: form.toString(),
        signal: req.signal,
      });
    } catch (err) {
      if ((err as { name?: string } | null)?.name === 'AbortError') {
        throw new ProviderError('aborted', '请求已取消', { providerId: this.id, cause: err });
      }
      throw new ProviderError('network', 'DeepL 网络请求失败', {
        providerId: this.id,
        cause: err,
        detail: String(err),
      });
    }

    if (!res.ok) throw await this.errorFromResponse(res);

    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new ProviderError('transient', 'DeepL 返回非 JSON', { providerId: this.id });
    }
    const translations = (json as { translations?: unknown }).translations;
    const first = Array.isArray(translations)
      ? (translations[0] as { text?: unknown; detected_source_language?: unknown } | undefined)
      : undefined;
    const text = first?.text;
    log('debug', 'deepl.response', {
      translationsCount: Array.isArray(translations) ? translations.length : 0,
      detectedSourceLanguage:
        typeof first?.detected_source_language === 'string'
          ? first.detected_source_language
          : undefined,
      targetChars: typeof text === 'string' ? text.replace(/\s+/g, '').length : 0,
    });
    if (typeof text !== 'string' || !text.trim()) {
      throw new ProviderError('invalid', 'DeepL 返回空译文', { providerId: this.id });
    }
    yield { content: text.trim() };
    yield { done: true };
  }

  private endpoint(): string {
    const configured = this.cfg.baseUrl.replace(/\/+$/, '');
    if (!/^https:\/\/api(?:-free)?\.deepl\.com/.test(configured)) {
      return `${configured}/v2/translate`;
    }
    const base = this.apiKey?.endsWith(':fx')
      ? 'https://api-free.deepl.com'
      : 'https://api.deepl.com';
    return `${base}/v2/translate`;
  }

  private async errorFromResponse(res: Response): Promise<ProviderError> {
    let body = '';
    try {
      body = (await res.text()).slice(0, 800);
    } catch {
      // ignore
    }
    const detail = body || `status ${res.status}`;
    if (res.status === 401 || res.status === 403) {
      return new ProviderError('auth', `DeepL 鉴权失败 (${res.status})`, {
        status: res.status,
        providerId: this.id,
        detail,
      });
    }
    if (res.status === 429) {
      const retryAfterSeconds = Number(res.headers.get('retry-after'));
      return new ProviderError('rate', 'DeepL 请求过于频繁 (429)', {
        status: res.status,
        providerId: this.id,
        detail,
        retryAfterMs: Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds * 1000
          : undefined,
      });
    }
    if (res.status === 456) {
      // Quota exhaustion is not transient: a 60 s retry loop would just burn
      // calls forever. Treat it as a long-lived configuration problem.
      return new ProviderError('config', 'DeepL 本月额度已用尽 (456)', {
        status: res.status,
        providerId: this.id,
        detail,
      });
    }
    if (res.status >= 500) {
      return new ProviderError('transient', `DeepL 服务端错误 (${res.status})`, {
        status: res.status,
        providerId: this.id,
        detail,
      });
    }
    return new ProviderError('invalid', `DeepL 请求失败 (${res.status})`, {
      status: res.status,
      providerId: this.id,
      detail,
    });
  }
}

function lastUserMessage(messages: ChatRequest['messages']): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return messages[i]!.content;
  }
  return '';
}
