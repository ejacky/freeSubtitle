import type { DebugCue, DebugSnapshot, ProviderTestResult } from '../../lib/messaging/protocol';
import { sendRuntime } from '../../lib/messaging/protocol';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

let snap: DebugSnapshot | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
function fmtTime(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const m = Math.floor(value / 60);
  const s = (value % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
}
function fmtAt(value?: number): string {
  if (!value) return '—';
  return new Date(value).toLocaleTimeString();
}
function fmtBytes(value?: number): string {
  if (!value) return '0 B';
  return value < 1024 ? `${value} B` : `${(value / 1024).toFixed(1)} KB`;
}
function fmtPct(value?: number): string {
  return `${Math.round((value ?? 0) * 100)}%`;
}
function cleanUrl(value?: string): string {
  if (!value) return '—';
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return value.split('?')[0] ?? value;
  }
}
function redactString(text: string): string {
  return text
    .replace(/gsk_[A-Za-z0-9_-]+/g, 'gsk_***')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/x-opencode-key["']?\s*[:=]\s*["']?[^"',\s]+/gi, 'x-opencode-key: ***')
    .replace(/(https?:\/\/[^"\s?]+)\?[^"\s]+/g, '$1?***');
}

function redact(value: unknown): string {
  return redactString(JSON.stringify(value, null, 2));
}
function rows(list: Array<[string, unknown, string?]>): string {
  return `<div class="rows">${list.map(([k, v, cls]) =>
    `<div class="row"><span class="k">${esc(k)}</span><span class="v ${cls ?? ''}">${esc(v)}</span></div>`,
  ).join('')}</div>`;
}
function chip(text: string, cls: string): string {
  return `<span class="chip ${cls}">${esc(text)}</span>`;
}

function renderCue(cue: DebugCue | undefined, sessionActive: boolean): void {
  const el = $('cue');
  if (!sessionActive) {
    el.innerHTML = '<div class="muted">当前没有正在翻译的页面。</div>';
    return;
  }
  if (!cue || !cue.visible) {
    el.innerHTML = '<div class="muted">当前时刻没有可见字幕（可能是静音、缺口或还在生成）。</div>';
    return;
  }
  const sourceChip = cue.source === 'cache' ? chip('缓存', 'good') : chip('实时', 'live');
  const pendingChip = cue.pending ? chip('翻译中', 'warn') : '';
  el.innerHTML = `
    <div class="chips">${sourceChip}${pendingChip}</div>
    <div class="cue-box">
      <div class="cue-src">${esc(cue.src || '—')}</div>
      <div class="cue-zh">${esc(cue.zh || (cue.pending ? '翻译中…' : '—'))}</div>
      <div class="muted">cue ${fmtTime(cue.start)} – ${fmtTime(cue.end)} · 视频 ${fmtTime(snap?.video?.currentTime)}</div>
    </div>`;
}

function renderPage(): void {
  const s = snap?.session;
  const v = snap?.video;
  const active = Boolean(s);
  if (!active) {
    $('page').innerHTML = `
      <div class="big-title">当前没有正在翻译的页面</div>
      <div class="muted">点视频页的扩展图标 → 开始翻译后，这里会显示页面和视频状态。</div>`;
    return;
  }
  const stateChip = s?.state === 'error' ? chip('error', 'bad')
    : s?.state === 'degraded' ? chip('降级', 'warn')
      : s?.state === 'running' ? chip('翻译中', 'good')
        : chip(s?.state ?? 'idle', 'warn');
  const playChip = v?.paused ? chip('已暂停', 'warn') : chip('播放中', 'good');
  const muteChip = v?.muted ? chip('静音', 'bad') : '';
  const drmChip = v?.drm ? chip('DRM', 'bad') : '';
  $('page').innerHTML = `
    <div class="big-title">${esc(v?.title || '未找到视频')}</div>
    <div class="url">${esc(cleanUrl(v?.pageUrl))}</div>
    <div class="chips">${stateChip}${playChip}${muteChip}${drmChip}</div>
    ${rows([
      ['会话意图', s?.intent ?? '—'],
      ['详情', s?.detail ?? '—'],
      ['视频时间', `${fmtTime(v?.currentTime)} / ${fmtTime(v?.duration)}`],
      ['视频尺寸', v ? `${v.width}×${v.height}` : '—'],
      ['mediaKey', snap?.mediaKey ?? '—'],
    ])}
    ${s?.detail ? `<div class="muted">${esc(s.detail)}</div>` : ''}`;
}

function problems(): Array<[string, 'good' | 'warn' | 'bad']> {
  const s = snap?.session;
  const v = snap?.video;
  if (!s) return [['没有活动会话；开始翻译后这里会显示视频页状态。', 'good']];
  const out: Array<[string, 'good' | 'warn' | 'bad']> = [];
  if (s.state === 'error') out.push([s.detail || '会话进入 error 状态。', 'bad']);
  if (!v) out.push(['当前页没有找到可翻译的视频元素。', 'bad']);
  if (v?.muted) out.push(['视频 muted=true，tabCapture 可能没有音频。', 'bad']);
  if ((s.audioLevel ?? 0) < 0.002 && !snap?.video?.paused) out.push(['音频电平为 0，检查静音、DRM、capture 是否暂停。', 'warn']);
  if (s.capturePaused) out.push([`capture 已暂停：${(s.pauseReasons ?? []).join(', ') || 'unknown'}`, 'warn']);
  if ((s.asrQueue ?? 0) > 0) out.push([`ASR 队列积压 ${s.asrQueue} 段，字幕可能延迟。`, 'warn']);
  const badProvider = s.providers.find((p) => p.ok === false || p.lastError);
  if (badProvider) out.push([`${badProvider.label}: ${badProvider.lastError ?? badProvider.skippedReason ?? '不可用'}`, 'bad']);
  if (!snap?.offscreen?.active) out.push(['offscreen 未启动；capture 尚未接上。', 'warn']);
  if (out.length === 0) out.push(['未发现明显问题。', 'good']);
  return out;
}

function renderPipeline(): void {
  const s = snap?.session;
  const o = snap?.offscreen;
  const c = snap?.content;
  const cue = c?.currentCue;
  const items: Array<[string, string, string, string]> = [
    ['tabCapture', o?.active ? '已启动' : '未启动', o?.lastError ?? '', o?.active ? 'good' : 'warn'],
    ['offscreen', o ? (o.paused ? '已暂停' : 'active') : '未创建', o?.captureContextState ? `AudioContext ${o.captureContextState}` : '', o?.active ? 'good' : 'warn'],
    ['VAD', o ? `${o.segmentCount} 段` : '—', o ? `最后 ${fmtTime(o.lastT0)}–${fmtTime(o.lastT1)} · ${fmtBytes(o.lastSegmentBytes)}` : '', 'good'],
    ['ASR', s ? `queue ${s.asrQueue ?? 0} / inflight ${s.asrInFlight ?? 0}` : '无会话', s?.asrInFlight ? '处理中' : '', (s?.asrQueue ?? 0) > 0 ? 'warn' : 'good'],
    ['翻译', s?.providers.map((p) => `${p.label}:${p.ok === true ? 'ok' : p.skippedReason ?? p.lastError ?? '?'}`).join(' · ') ?? '—', '', s?.providers.some((p) => p.ok === false) ? 'warn' : 'good'],
    ['overlay', c?.overlayHost ? 'active' : 'missing', cue ? `${cue.source === 'cache' ? '缓存' : '实时'} ${fmtTime(cue.start)}–${fmtTime(cue.end)}` : '', c?.overlayHost ? 'good' : 'warn'],
  ];
  $('pipeline').innerHTML = items.map(([name, value, detail, tone]) =>
    `<div class="stage"><span class="name">${esc(name)}</span><span class="detail"><span class="chip ${tone}">${esc(value)}</span> ${esc(detail)}</span></div>`,
  ).join('');
}

function renderAudio(): void {
  const s = snap?.session;
  const o = snap?.offscreen;
  const level = s?.audioLevel ?? 0;
  const history = s?.audioLevelHistory ?? [];
  const spark = history.length
    ? history.map((v) => '▁▂▃▄▅▆▇█'[Math.min(7, Math.max(0, Math.round(v * 40)))]).join('')
    : '—';
  $('audio').innerHTML = `
    <div class="muted">当前音频电平 ${fmtPct(level)}</div>
    <div class="bar"><span style="width:${Math.min(100, Math.round(level * 400))}%"></span></div>
    <div class="muted">历史 ${esc(spark)}</div>
    ${rows([
      ['anchor', s?.captureStartVideoTime ?? '—'],
      ['timeKnown', s?.timeKnown ? '是' : '否'],
      ['untimed', s?.untimed ? '是（不写缓存）' : '否'],
      ['captureEpoch', s?.captureEpoch ?? '—'],
      ['offscreenEpoch', o?.epoch ?? '—'],
      ['capturePaused', s?.capturePaused ? '是' : '否'],
      ['unanchored', s?.stats?.unanchoredCount ?? 0],
      ['staleSegment', s?.stats?.staleSegmentCount ?? 0],
      ['selfHealed', s?.stats?.selfHealedCount ?? 0],
      ['pauseReasons', (s?.pauseReasons ?? []).join(', ') || '无'],
      ['captureMode', s?.captureMode ?? o?.processorMode ?? '—'],
      ['offscreen', o ? `${o.active ? 'active' : 'inactive'}${o.paused ? ' / paused' : ''}` : '未创建'],
      ['streamActive', o?.streamActive === undefined ? '—' : o.streamActive ? '是' : '否'],
      ['采样率/声道', o ? `${o.sampleRate ?? '?'} Hz / ${o.channelCount ?? '?'}` : '—'],
      ['最后音频段', o ? `${fmtTime(o.lastT0)}–${fmtTime(o.lastT1)} · ${fmtBytes(o.lastSegmentBytes)}` : '—'],
      ['最后可听', fmtAt(s?.lastAudibleAt)],
      ['最后 segment', fmtAt(s?.lastSegmentAt)],
      ['最近 seek', `${fmtTime(s?.lastSeekFrom)} → ${fmtTime(s?.lastSeekTo)}`],
      ['generation', s?.generation ?? '—'],
      ['offscreen 采样', fmtAt(o?.at)],
    ])}`;
}

function render(): void {
  if (!snap) return;
  $('sub').textContent = `扩展 ${snap.extensionVersion} · ${fmtAt(snap.at)}`;
  renderPage();
  renderCue(snap.content?.currentCue, Boolean(snap.session));
  $('problems').innerHTML = problems()
    .map(([text, tone]) => `<div class="problem ${tone}">${esc(text)}</div>`)
    .join('');
  renderPipeline();
  renderAudio();
  $('providers').innerHTML = rows([
    ['Groq Key', snap.secrets.groq ? '已保存' : '未保存'],
    ['OpenCode Key', snap.secrets['opencode-go'] ? '已保存' : '未保存'],
    ['DeepL Key', snap.secrets.deepl ? '已保存' : '未保存'],
    ...(snap.session?.providers ?? []).map((p) => [p.label, p.ok === true ? 'ok' : p.skippedReason ?? p.lastError ?? '未知'] as [string, string]),
  ]);
  $('cache').innerHTML = snap.track?.found
    ? rows([
        ['状态', snap.track.status ?? '—'],
        ['cue 数', snap.track.cues ?? 0],
        ['覆盖率', fmtPct(snap.track.progress)],
        ['中文覆盖', fmtPct(snap.track.usable)],
        ['mediaKey', snap.mediaKey ?? '—'],
      ])
    : '<div class="muted">当前视频没有缓存。</div>';
  $('lastError').textContent = snap.lastError ? `最近错误：${snap.lastError}` : '最近错误：无';
  $('lastWarning').textContent = snap.lastWarning ? `最近警告：${snap.lastWarning}` : '';
  const logs = snap.logs.slice(-30).reverse();
  $('logs').innerHTML = logs.map((raw) => {
    const entry = raw as { at?: number; level?: string; event?: string; data?: unknown };
    const level = entry.level === 'error' ? 'bad' : entry.level === 'warn' ? 'warn' : 'ok';
    return `<div class="log-item"><span class="t">${esc(fmtAt(entry.at))}</span><span class="lv ${level}">${esc(entry.level ?? '')}</span><span>${esc(entry.event ?? '')} ${esc(JSON.stringify(entry.data ?? {}).slice(0, 300))}</span></div>`;
  }).join('');
  $('raw').textContent = redact(snap);
}

async function refresh(): Promise<void> {
  if (document.hidden) return;
  try {
    snap = await sendRuntime<DebugSnapshot>({ type: 'diagnostics.get' });
    render();
  } catch (err) {
    $('sub').textContent = `诊断失败：${String(err)}`;
  }
}

async function test(id: string, direction: 'translation' | 'asr', el: HTMLElement): Promise<void> {
  el.textContent = '测试中…';
  el.className = 'muted';
  try {
    const res = await sendRuntime<ProviderTestResult>({ type: 'provider.test', providerId: id, direction });
    el.textContent = res.ok ? `正常${res.latencyMs ? ` · ${res.latencyMs}ms` : ''}` : res.message;
    el.className = res.ok ? 'chip good' : 'chip bad';
  } catch (err) {
    el.textContent = String(err);
    el.className = 'chip bad';
  }
}

$('refresh').addEventListener('click', () => void refresh());
$('copySummary').addEventListener('click', async () => {
  if (!snap) return;
  const s = snap.session;
  const cue = snap.content?.currentCue;
  const lines = [
    `页面: ${snap.video?.title ?? '无'}`,
    `URL: ${cleanUrl(snap.video?.pageUrl)}`,
    `会话: ${s ? `${s.intent}/${s.state} ${s.detail ?? ''}` : '无'}`,
    `视频: ${fmtTime(snap.video?.currentTime)}/${fmtTime(snap.video?.duration)} paused=${snap.video?.paused} muted=${snap.video?.muted}`,
    `字幕: ${cue ? `${cue.source} ${fmtTime(cue.start)}-${fmtTime(cue.end)} ${cue.src} => ${cue.zh}` : '无'}`,
    `音频: ${fmtPct(s?.audioLevel)} capturePaused=${s?.capturePaused} reasons=${(s?.pauseReasons ?? []).join(',')}`,
    `offscreen: ${snap.offscreen ? `${snap.offscreen.active}/${snap.offscreen.paused} segments=${snap.offscreen.segmentCount}` : '无'}`,
    `缓存: ${snap.track?.found ? `${snap.track.status} ${snap.track.cues} 条` : '无'}`,
  ];
  await navigator.clipboard.writeText(lines.join('\n'));
  $('sub').textContent = '可读摘要已复制';
});
$('copyJson').addEventListener('click', async () => {
  if (!snap) return;
  await navigator.clipboard.writeText(redact(snap));
  $('sub').textContent = '诊断 JSON 已复制';
});
$('testGroq').addEventListener('click', () => void test('groq-whisper', 'asr', $('groqStatus')));
$('testOpenCode').addEventListener('click', () => void test('opencode-deepseek', 'translation', $('opencodeStatus')));
$('testDeepL').addEventListener('click', () => void test('deepl', 'translation', $('deeplStatus')));
$('clearCache').addEventListener('click', async () => {
  await sendRuntime({ type: 'cache.clear' });
  await refresh();
});
$('clearLogs').addEventListener('click', () => { $('logs').innerHTML = ''; });
$('copyLogs').addEventListener('click', async () => {
  if (!snap) return;
  const entries = snap.logs.slice(-150).map((raw) => {
    const entry = raw as { at?: number; level?: string; event?: string; data?: unknown };
    return `[${fmtAt(entry.at)}] ${entry.level ?? ''} ${entry.event ?? ''} ${JSON.stringify(entry.data ?? {})}`;
  });
  const text = [
    `freeSubtitle ${snap.extensionVersion}`,
    `at: ${fmtAt(snap.at)}`,
    snap.lastError ? `lastError: ${snap.lastError}` : 'lastError: 无',
    snap.lastWarning ? `lastWarning: ${snap.lastWarning}` : '',
    '---',
    ...(entries.length > 0 ? entries : ['无最近日志']),
  ].join('\n');
  await navigator.clipboard.writeText(redactString(text));
  $('sub').textContent = `已复制最近 ${entries.length} 条日志`;
});

void refresh();
timer = setInterval(() => { void refresh(); }, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
window.addEventListener('unload', () => { if (timer) clearInterval(timer); });
