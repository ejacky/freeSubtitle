import type { SettingsView } from '../../types';
import type { ProviderTestResult } from '../../lib/messaging/protocol';
import type { Settings } from '../../lib/settings/schema';
import { sendRuntime } from '../../lib/messaging/protocol';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const groqKey = $<HTMLInputElement>('groqKey');
const opencodeKey = $<HTMLInputElement>('opencodeKey');
const deeplKey = $<HTMLInputElement>('deeplKey');
const groqStatus = $<HTMLSpanElement>('groqStatus');
const opencodeStatus = $<HTMLSpanElement>('opencodeStatus');
const deeplStatus = $<HTMLSpanElement>('deeplStatus');
const translationProvider = $<HTMLSelectElement>('translationProvider');
const providerHint = $<HTMLParagraphElement>('providerHint');
const layout = $<HTMLSelectElement>('layout');
const position = $<HTMLSelectElement>('position');
const fontScale = $<HTMLInputElement>('fontScale');
const opacity = $<HTMLInputElement>('opacity');
const hideNative = $<HTMLInputElement>('hideNative');
const autoPause = $<HTMLInputElement>('autoPause');
const consent = $<HTMLInputElement>('consent');
const clearCache = $<HTMLButtonElement>('clearCache');
const exportLogs = $<HTMLButtonElement>('exportLogs');
const openDebug = $<HTMLButtonElement>('openDebug');
const resetPosition = $<HTMLButtonElement>('resetPosition');
const cacheState = $<HTMLSpanElement>('cacheState');
const saveBtn = $<HTMLButtonElement>('saveBtn');
const saveState = $<HTMLSpanElement>('saveState');
const toast = $<HTMLDivElement>('toast');

let settings: Settings;
let pendingSecrets: Record<string, string> = {};
let toastTimer: ReturnType<typeof setTimeout> | undefined;

function updateProviderHint(): void {
  providerHint.textContent =
    translationProvider.value === 'deepl'
      ? '默认 DeepL：填写 Groq + DeepL Key（Free Key 以 :fx 结尾）；没有可切 OpenCode。'
      : '当前 OpenCode Go：填写 Groq + OpenCode Key。';
  document.querySelectorAll<HTMLElement>('[data-key-provider]').forEach((field) => {
    field.classList.toggle('current', field.dataset.keyProvider === translationProvider.value);
  });
}

function showToast(message: string, error = false): void {
  toast.textContent = message;
  toast.classList.toggle('error', error);
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3800);
}

function readForm(): Settings {
  const next = {
    ...settings,
    output: { ...settings.output },
    privacy: { ...settings.privacy },
    ui: { ...settings.ui },
  };
  next.translationProvider = translationProvider.value as Settings['translationProvider'];
  next.output.layout = layout.value as Settings['output']['layout'];
  next.output.position = position.value as Settings['output']['position'];
  next.output.fontScale = Number(fontScale.value) || 1;
  next.output.opacity = Number(opacity.value) || 0.5;
  next.output.hideNative = hideNative.checked;
  next.privacy.consentAccepted = consent.checked;
  next.ui.autoPause = autoPause.checked;
  return next;
}

interface SaveResult {
  ok: boolean;
  restartRequired?: boolean;
}

async function save(silent = false): Promise<SaveResult> {
  try {
    const next = readForm();
    saveState.textContent = '保存中…';
    const res = await sendRuntime<{ ok: boolean; settings?: Settings; error?: string; restartRequired?: boolean }>({
      type: 'settings.update',
      settings: next,
      secrets: pendingSecrets,
    });
    if (!res?.ok) throw new Error(res?.error ?? '保存失败');
    if (res.settings) settings = res.settings;
    pendingSecrets = {};
    groqKey.value = '';
    opencodeKey.value = '';
    deeplKey.value = '';
    groqKey.placeholder = (await sendRuntime<SettingsView>({ type: 'settings.get' })).secrets.groq ? '已保存，留空不修改' : '未设置';
    opencodeKey.placeholder = '已保存，留空不修改';
    deeplKey.placeholder = '已保存，留空不修改';
    saveState.textContent = '已保存';
    if (!silent) showToast(res.restartRequired ? '翻译服务已切换，当前翻译已停止；请重新开始翻译' : '设置已保存');
    return { ok: true, restartRequired: Boolean(res.restartRequired) };
  } catch (err) {
    saveState.textContent = '保存失败';
    showToast(String(err instanceof Error ? err.message : err), true);
    return { ok: false };
  }
}

async function test(id: string, direction: 'translation' | 'asr', el: HTMLSpanElement): Promise<void> {
  el.textContent = '测试中…';
  const saved = await save(true);
  if (!saved.ok) { el.textContent = '请先保存'; return; }
  if (saved.restartRequired) showToast('翻译服务已切换，当前翻译已停止；请重新开始翻译');
  try {
    const res = await sendRuntime<ProviderTestResult>({ type: 'provider.test', providerId: id, direction });
    el.textContent = res.ok ? `正常${res.latencyMs ? ` · ${res.latencyMs}ms` : ''} · ${res.message}` : res.message;
    el.classList.toggle('ok', res.ok);
    el.classList.toggle('error', !res.ok);
  } catch (err) {
    el.textContent = String(err instanceof Error ? err.message : err);
    el.classList.remove('ok');
    el.classList.add('error');
  }
}

async function init(): Promise<void> {
  const data = await sendRuntime<SettingsView>({ type: 'settings.get' });
  settings = data.settings;
  translationProvider.value = settings.translationProvider;
  updateProviderHint();
  layout.value = settings.output.layout;
  position.value = settings.output.position;
  fontScale.value = String(settings.output.fontScale);
  opacity.value = String(settings.output.opacity);
  hideNative.checked = settings.output.hideNative;
  autoPause.checked = settings.ui.autoPause ?? true;
  consent.checked = settings.privacy.consentAccepted;
  groqKey.placeholder = data.secrets.groq ? '已保存，留空不修改' : '未设置';
  opencodeKey.placeholder = data.secrets['opencode-go'] ? '已保存，留空不修改' : '未设置';
  deeplKey.placeholder = data.secrets.deepl ? '已保存，留空不修改' : '未设置';
  cacheState.textContent = '字幕缓存保存在本机 IndexedDB';
}

groqKey.addEventListener('input', () => { if (groqKey.value.trim()) pendingSecrets.groq = groqKey.value.trim(); });
opencodeKey.addEventListener('input', () => { if (opencodeKey.value.trim()) pendingSecrets['opencode-go'] = opencodeKey.value.trim(); });
deeplKey.addEventListener('input', () => { if (deeplKey.value.trim()) pendingSecrets.deepl = deeplKey.value.trim(); });
$('testGroq').addEventListener('click', () => void test('groq-whisper', 'asr', groqStatus));
$('testOpenCode').addEventListener('click', () => void test('opencode-deepseek', 'translation', opencodeStatus));
$('testDeepL').addEventListener('click', () => void test('deepl', 'translation', deeplStatus));
translationProvider.addEventListener('change', updateProviderHint);
saveBtn.addEventListener('click', () => void save());
clearCache.addEventListener('click', async () => {
  await sendRuntime({ type: 'cache.clear' });
  showToast('字幕缓存已清空');
});
exportLogs.addEventListener('click', async () => {
  try {
    const data = await sendRuntime<{ logs: unknown[] }>({ type: 'logs.get' });
    await navigator.clipboard.writeText(JSON.stringify(data.logs, null, 2));
    showToast('诊断日志已复制');
  } catch (err) {
    showToast(String(err), true);
  }
});
openDebug.addEventListener('click', () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('debug.html') });
});
resetPosition.addEventListener('click', async () => {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((key) => key.startsWith('fs-overlay-pos:'));
  if (keys.length > 0) await chrome.storage.local.remove(keys);
  showToast('字幕位置已恢复默认');
});
void init().catch((err) => showToast(String(err), true));
