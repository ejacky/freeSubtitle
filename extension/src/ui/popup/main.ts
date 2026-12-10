import type { SessionView, SettingsView, TrackSummary } from '../../types';
import type { Settings } from '../../lib/settings/schema';
import type { StartResult, TrackLookupResult } from '../../lib/messaging/protocol';
import { sendRuntime } from '../../lib/messaging/protocol';

const statusDot = document.getElementById('statusDot') as HTMLSpanElement;
const statusText = document.getElementById('statusText') as HTMLDivElement;
const detail = document.getElementById('detail') as HTMLDivElement;
const startBtn = document.getElementById('startBtn') as HTMLButtonElement;
const continueBtn = document.getElementById('continueBtn') as HTMLButtonElement;
const stopBtn = document.getElementById('stopBtn') as HTMLButtonElement;
const notice = document.getElementById('notice') as HTMLDivElement;
const optionsLink = document.getElementById('optionsLink') as HTMLButtonElement;
const debugLink = document.getElementById('debugLink') as HTMLButtonElement;
const stats = document.getElementById('stats') as HTMLSpanElement;
const setup = document.getElementById('setup') as HTMLDivElement;
const setupDetail = document.getElementById('setupDetail') as HTMLDivElement;
const cacheCard = document.getElementById('cacheCard') as HTMLDivElement;
const cacheTitle = document.getElementById('cacheTitle') as HTMLDivElement;
const cacheDetail = document.getElementById('cacheDetail') as HTMLDivElement;

let settings: Settings | null = null;
let view: SessionView | null = null;
let lookup: TrackLookupResult | null = null;
let backlog: { segments: number; translations: number } = { segments: 0, translations: 0 };
let busy = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;

function setNotice(message: string, error = false): void {
  notice.hidden = !message;
  notice.textContent = message;
  notice.classList.toggle('error', error);
}

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  return (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
}

function backlogText(): string {
  const total = backlog.segments + backlog.translations;
  if (total === 0) return '';
  return `（后台补全：${backlog.segments} 段 / ${backlog.translations} 条）`;
}

function supportedUrl(url?: string): boolean {
  return !url || /^https?:/i.test(url);
}

function render(): void {
  if (!settings) return;
  const active = Boolean(view?.active);
  const state = view?.state ?? 'idle';
  const track: TrackSummary | undefined = view?.track ?? lookup?.track;
  const complete = track?.found && track.status === 'complete';
  const partial = track?.found && track.status === 'partial';
  const keysReady = Boolean((settings as Settings & { __keysReady?: boolean }).__keysReady);
  const usable = Math.round((track?.usable ?? 0) * 100);

  statusDot.className = 'dot';
  setup.hidden = keysReady;
  if (!keysReady) {
    const provider = settings!.providers.translation.find((p) => p.id === settings!.translationProvider);
    const suffix =
      provider?.id === 'deepl' ? '没有 DeepL Key 可切 OpenCode。' : '';
    setupDetail.textContent = `需要 Groq 与 ${provider?.label ?? settings.translationProvider} 的 Key。${suffix}`;
  }

  if (active) {
    statusDot.classList.add(state === 'error' ? 'bad' : state === 'degraded' ? 'warn' : 'busy');
    statusText.textContent = view?.autoPaused ? '字幕落后，已暂停' : '翻译中';
    detail.textContent = view?.detail ?? '';
    startBtn.hidden = true;
    stopBtn.hidden = false;
    continueBtn.hidden = !view?.autoPaused;
    cacheCard.hidden = true;
    if (view?.stats) {
      const minutes = Math.max(1, Math.round((Date.now() - view.stats.startedAt) / 60000));
      const level = Math.round((view.audioLevel ?? 0) * 100);
      stats.textContent = `${minutes} 分钟 · ${view.stats.translatedCues} 条 · 音频 ${level}%`;
    }
    return;
  }

  startBtn.hidden = false;
  stopBtn.hidden = true;
  continueBtn.hidden = true;
  stats.textContent = '';
  if (!settings.privacy.consentAccepted || !keysReady) {
    statusDot.classList.add('warn');
    statusText.textContent = '还需完成设置';
    detail.textContent = !settings.privacy.consentAccepted ? '请先同意隐私说明。' : '请先填写当前翻译服务与 Groq 的 Key。';
    startBtn.textContent = '去完成设置';
    startBtn.dataset.action = 'settings';
    cacheCard.hidden = true;
    return;
  }

  startBtn.dataset.action = 'start';
  if (lookup?.needsFramePermission) {
    statusDot.classList.add('warn');
    statusText.textContent = '视频在嵌入播放器中';
    detail.textContent = `需要访问 ${lookup.missingOrigins?.join('、') || '嵌入播放器站点'} 才能读取视频时间轴；只用于该嵌入站点。`;
    startBtn.textContent = '授权并继续';
    cacheCard.hidden = true;
    return;
  }
  if (complete) {
    statusDot.classList.add('ok');
    statusText.textContent = '缓存已就绪';
    detail.textContent = '第二次播放只读缓存，不再调用 ASR/翻译。';
    startBtn.textContent = usable < 100 ? `播放中文字幕（中文 ${usable}%）` : '播放中文字幕';
    cacheCard.hidden = false;
    cacheTitle.textContent = usable < 100 ? `中文覆盖 ${usable}%` : '完整缓存';
    cacheDetail.textContent = usable < 100
      ? `存在未翻译片段；播放时保留原文${backlogText()}`
      : `可以直接实时显示${backlogText()}`;
  } else if (partial) {
    statusDot.classList.add('warn');
    statusText.textContent = `已有部分缓存（${Math.round((track?.progress ?? 0) * 100)}%）`;
    detail.textContent = '立即播放已有缓存，不再抓音频；已入库的缺失片段由后台补全。';
    startBtn.textContent = `播放中文字幕（已有 ${usable}%）`;
    cacheCard.hidden = false;
    cacheTitle.textContent = `部分缓存 · ${track?.cues ?? 0} 条`;
    cacheDetail.textContent = `缺失部分后台补全中，播放不受影响${backlogText()}`;
  } else {
    statusDot.classList.add('ok');
    statusText.textContent = '第一次播放';
    detail.textContent = '从当前播放位置实时翻译，并写入缓存；当前位置已有缓存会立即显示。';
    startBtn.textContent = '开始翻译';
    cacheCard.hidden = true;
  }
}

async function load(): Promise<void> {
  try {
    const data = await sendRuntime<SettingsView>({ type: 'settings.get' });
    settings = data.settings;
    view = data.session;
    const tab = await activeTab();
    if (tab?.id) {
      lookup = await sendRuntime<TrackLookupResult>({ type: 'track.lookup', tabId: tab.id });
    }
    backlog = await sendRuntime<{ segments: number; translations: number }>({ type: 'backlog.summary' })
      .catch(() => ({ segments: 0, translations: 0 }));
    // settings.get does not return secret keys; the presence flags do.
    const selected = settings!.providers.translation.find((p) => p.id === settings!.translationProvider);
    const selectedKey = selected?.apiKeyStorageKey;
    const keysReady = Boolean(data.secrets.groq) && (!selectedKey || Boolean(data.secrets[selectedKey]));
    (settings as Settings & { __keysReady?: boolean }).__keysReady = keysReady;
    render();
    if (tab && !supportedUrl(tab.url)) {
      setNotice('当前页面不是普通网页，无法注入字幕。', true);
      startBtn.disabled = true;
    } else {
      startBtn.disabled = busy;
    }
  } catch (err) {
    setNotice(`无法连接扩展后台：${String(err)}`, true);
  }
}

async function start(): Promise<void> {
  if (busy) return;
  if (startBtn.dataset.action === 'settings') {
    chrome.runtime.openOptionsPage();
    return;
  }
  busy = true;
  startBtn.disabled = true;
  try {
    if (lookup?.needsFramePermission) {
      const origins = (lookup.missingOrigins ?? []).map((origin) => `${origin}/*`);
      if (origins.length === 0) throw new Error('无法确定嵌入播放器所在站点');
      const granted = await chrome.permissions.request({ origins });
      if (!granted) {
        throw new Error('未授权嵌入播放器，无法读取视频时间轴，翻译未开始');
      }
      const tab = await activeTab();
      if (!tab?.id) throw new Error('找不到当前标签页');
      lookup = await sendRuntime<TrackLookupResult>({ type: 'track.lookup', tabId: tab.id });
      if (!lookup?.video) {
        throw new Error('已授权，但仍无法读取嵌入视频；该播放器可能禁止扩展注入');
      }
    }
    const tab = await activeTab();
    if (!tab?.id) throw new Error('找不到当前标签页');
    if (!lookup?.video) throw new Error('当前页面没有找到可翻译的视频');
    const track = lookup?.track;
    // Any usable cache wins: the second pass must be instant and must not
    // re-run ASR/translation.
    const intent = track?.found && (track.cues ?? 0) > 0 ? 'cached' : 'live';
    let streamId = '';
    if (intent === 'live') {
      await sendRuntime({ type: 'session.prepare' });
      streamId = await new Promise<string>((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
          const error = chrome.runtime.lastError;
          if (error || !id) reject(new Error(error?.message ?? '无法捕获当前标签页音频'));
          else resolve(id);
        });
      });
    }
    const result = await sendRuntime<StartResult>({
      type: 'session.start',
      tabId: tab.id,
      streamId,
      intent,
      mediaKey: lookup?.mediaKey,
    });
    if (!result?.ok) throw new Error(result?.error ?? '启动失败');
    await load();
  } catch (err) {
    setNotice(String(err instanceof Error ? err.message : err), true);
  } finally {
    busy = false;
    startBtn.disabled = false;
    render();
  }
}

async function stop(): Promise<void> {
  if (busy) return;
  busy = true;
  try { await sendRuntime({ type: 'session.stop' }); await load(); }
  catch (err) { setNotice(String(err), true); }
  finally { busy = false; render(); }
}

startBtn.addEventListener('click', () => void start());
stopBtn.addEventListener('click', () => void stop());
continueBtn.addEventListener('click', async () => {
  await sendRuntime({ type: 'playback.continue' });
  await load();
});
optionsLink.addEventListener('click', () => chrome.runtime.openOptionsPage());
debugLink.addEventListener('click', () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('debug.html') });
});

void load();
pollTimer = setInterval(() => { void load().catch(() => undefined); }, 1000);
window.addEventListener('unload', () => { if (pollTimer) clearInterval(pollTimer); });
