import type { Cue, Layout, LiveLine, TrackCue, TranslatedCue } from '../types';
import type { Settings } from '../lib/settings/schema';
import { bottomSafeOffset, clampOverlayBottom, shouldShowSource } from '../lib/subtitle-layout';

const HOST_ID = 'free-subtitle-overlay-host';
const NATIVE_STYLE_ID = 'free-subtitle-native-hide';

const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.wrap {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  pointer-events: none;
  font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif;
}
.cue {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  max-width: 92vw;
  padding: 6px 12px 7px;
  border-radius: 8px;
  background: rgba(0, 0, 0, var(--fs-opacity, 0.56));
  text-align: center;
  line-height: 1.35;
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.22);
  transition: opacity 120ms ease;
}
.cue.hidden { display: none; }
.src {
  white-space: pre-line;
  color: #dbeafe;
  font-size: calc(var(--fs-size, 28px) * 0.72);
  font-weight: 500;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
  overflow-wrap: anywhere;
}
.zh {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
  white-space: pre-line;
  color: #ffffff;
  font-size: var(--fs-size, 28px);
  font-weight: 650;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.95);
  overflow-wrap: anywhere;
}
.src:empty { display: none; }
.zh-text:empty { display: none; }
.cue.compact .src {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
  overflow: hidden;
}
.cue.compact .zh-text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.drag-handle {
  pointer-events: auto;
  position: absolute;
  left: 50%;
  top: -9px;
  transform: translateX(-50%);
  width: 42px;
  height: 14px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.35);
  cursor: ns-resize;
  touch-action: none;
}
.drag-handle::before {
  content: '';
  position: absolute;
  left: 50%;
  top: 50%;
  width: 16px;
  height: 2px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.8);
  transform: translate(-50%, -50%);
}
.zh.pending { color: #e2e8f0; font-weight: 500; }
.source-badge {
  display: inline-block;
  margin-left: 8px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(37, 99, 235, 0.85);
  color: #fff;
  font-size: calc(var(--fs-size, 28px) * 0.38);
  font-weight: 600;
  vertical-align: middle;
  opacity: 0.95;
}
.source-badge.cache { background: rgba(22, 163, 74, 0.88); }
.source-badge.live { background: rgba(37, 99, 235, 0.88); }
.badge[hidden] { display: none; }
.badge {
  display: inline-block;
  margin-left: 8px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(220, 38, 38, 0.82);
  color: #fff;
  font-size: calc(var(--fs-size, 28px) * 0.42);
  font-weight: 600;
  vertical-align: middle;
}
.live .cue { opacity: 0.98; }
.toast {
  position: fixed;
  left: 50%;
  top: 18px;
  transform: translateX(-50%);
  max-width: 80vw;
  padding: 8px 14px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.92);
  color: #fff;
  font-size: 13px;
  line-height: 1.4;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
  transition: opacity 160ms ease;
}
.toast.hidden { display: none; }
.buffer {
  position: fixed;
  left: 50%;
  top: 18px;
  transform: translateX(-50%);
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 13px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.96);
  color: #fff;
  font-size: 13px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
}
.buffer.hidden { display: none; }
.buffer button {
  pointer-events: auto;
  border: 1px solid #475569;
  border-radius: 7px;
  background: #1e293b;
  color: #fff;
  padding: 4px 8px;
  font: inherit;
  cursor: pointer;
}
`;

export class SubtitleOverlay {
  private host: HTMLDivElement | null = null;
  private readonly owner = crypto.randomUUID();
  private shadow: ShadowRoot | null = null;
  private wrap: HTMLDivElement | null = null;
  private cueEl: HTMLDivElement | null = null;
  private srcEl: HTMLDivElement | null = null;
  private zhEl: HTMLDivElement | null = null;
  private zhTextEl: HTMLSpanElement | null = null;
  private badgeEl: HTMLSpanElement | null = null;
  private sourceBadgeEl: HTMLSpanElement | null = null;
  private cacheCueIds = new Set<string>();
  private toastEl: HTMLDivElement | null = null;
  private bufferEl: HTMLDivElement | null = null;
  private bufferTimer?: ReturnType<typeof setInterval>;
  private nativeStyle: HTMLStyleElement | null = null;

  private video: HTMLVideoElement | null = null;
  private settings: Settings;
  private sourceCues = new Map<string, Cue>();
  private sortedCues: Cue[] = [];
  private translated = new Map<string, TranslatedCue>();
  private live: LiveLine[] = [];
  private liveAt = 0;
  private dragEl: HTMLDivElement | null = null;
  private customRatio: number | null = null;
  private dragStart: { y: number; ratio: number } | null = null;
  private dragMove = (event: PointerEvent) => this.onDragMove(event);
  private dragEnd = () => this.onDragEnd();
  private onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local') return;
    const key = this.storageKey();
    if (!(key in changes)) return;
    const ratio = changes[key]?.newValue?.ratio;
    this.customRatio = typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : null;
    this.lastKey = '';
  };
  private placeholder: string | null = null;
  private placeholderTimer?: ReturnType<typeof setTimeout>;
  private placeholderHideTimer?: ReturnType<typeof setTimeout>;
  private raf = 0;
  private lastKey = '';
  private toastTimer?: ReturnType<typeof setTimeout>;
  private active = false;
  private fallback = false;
  private onFullscreen = () => this.reparent();

  constructor(settings: Settings) {
    this.settings = settings;
  }

  get isActive(): boolean {
    return this.active;
  }

  attach(video: HTMLVideoElement): void {
    this.video = video;
    this.fallback = false;
    this.active = true;
    this.ensureHost();
    this.ensureNativeHidden();
    this.reparent();
    this.startLoop();
  }

  setVideo(video: HTMLVideoElement | null): void {
    this.video = video;
    if (video) {
      this.fallback = false;
      this.active = true;
      this.ensureHost();
      this.ensureNativeHidden();
      this.reparent();
      this.startLoop();
    }
  }

  /**
   * Audio-only fallback when no <video> can be found (e.g. a player rendered in
   * a closed shadow root or a site-specific widget). Shows a page-bottom bar so
   * live ASR subtitles are not lost.
   */
  activateFallback(): void {
    this.active = true;
    this.fallback = true;
    this.video = null;
    this.ensureHost();
    this.ensureNativeHidden();
    this.reparent();
    this.startLoop();
  }

  setSettings(settings: Settings): void {
    this.settings = settings;
    this.applySettings();
    this.lastKey = '';
  }

  addCues(cues: Cue[]): void {
    for (const cue of cues) this.sourceCues.set(cue.id, cue);
    this.sortedCues = [...this.sourceCues.values()].sort((a, b) => a.start - b.start);
  }

  loadTrack(cues: TrackCue[]): void {
    this.sourceCues.clear();
    this.translated.clear();
    this.cacheCueIds.clear();
    for (const cue of cues) {
      this.cacheCueIds.add(cue.id);
      this.sourceCues.set(cue.id, {
        id: cue.id,
        start: cue.start,
        end: cue.end,
        text: cue.src,
        lang: 'ja',
      });
      this.translated.set(cue.id, {
        id: cue.id,
        zh: cue.zh,
        // A cached pending cue has no Chinese yet; showing "翻译中…" forever is
        // worse than the honest "原文 + 未翻译". The DB keeps pending so the
        // backfill can still fill it in.
        status: cue.status === 'pending' ? 'failed' : cue.status,
      });
    }
    this.sortedCues = [...this.sourceCues.values()].sort((a, b) => a.start - b.start);
    this.lastKey = '';
  }

  upsert(cues: TranslatedCue[]): void {
    for (const cue of cues) this.translated.set(cue.id, cue);
    this.lastKey = '';
  }

  setLive(lines: LiveLine[]): void {
    this.live = lines.slice(-2);
    this.liveAt = performance.now();
    // While paused keep the paused hint: live lines stay on screen for 15 s and
    // render() already hides the hint behind them.
    const paused = Boolean(this.video?.paused) && !this.video?.ended;
    if (this.live.length > 0 && !paused) this.clearPlaceholder();
    this.lastKey = '';
  }

  showPlaceholder(text: string, fallbackText = '当前位置没有检测到语音', afterMs = 10000): void {
    this.placeholder = text;
    this.clearPlaceholderTimers();
    this.placeholderTimer = setTimeout(() => {
      if (!this.placeholder) return;
      this.placeholder = fallbackText;
      this.lastKey = '';
      // A hint that never expires looks like "still working" forever (silent
      // video, no speech). Swap to the honest text, then hide it.
      this.placeholderHideTimer = setTimeout(() => {
        this.placeholderHideTimer = undefined;
        if (!this.placeholder) return;
        this.placeholder = null;
        this.lastKey = '';
      }, 10_000);
    }, afterMs);
    this.lastKey = '';
  }

  hasCueAt(time: number): boolean {
    return Boolean(this.findCue(time));
  }

  showPausedPlaceholder(text: string): void {
    this.clearPlaceholderTimers();
    this.placeholder = text;
    this.lastKey = '';
  }

  clearPlaceholder(): void {
    this.clearPlaceholderTimers();
    this.placeholder = null;
  }

  private clearPlaceholderTimers(): void {
    if (this.placeholderTimer) clearTimeout(this.placeholderTimer);
    this.placeholderTimer = undefined;
    if (this.placeholderHideTimer) clearTimeout(this.placeholderHideTimer);
    this.placeholderHideTimer = undefined;
  }

  clear(): void {
    this.sourceCues.clear();
    this.sortedCues = [];
    this.translated.clear();
    this.live = [];
    this.cacheCueIds.clear();
    this.clearPlaceholder();
    this.hideCue();
  }

  /** Seeking should only drop rolling ASR lines, not the captions already fetched. */
  clearLive(): void {
    this.live = [];
    this.lastKey = '';
  }

  showBuffer(seconds: number, onContinue: () => void): void {
    this.ensureHost();
    if (!this.bufferEl) return;
    this.bufferEl.textContent = '字幕生成落后，已暂停 · ';
    const label = document.createElement('span');
    label.textContent = `${seconds} 秒后自动继续`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '继续播放（字幕可能落后）';
    btn.addEventListener('click', () => { this.hideBuffer(); onContinue(); });
    this.bufferEl.append(label, btn);
    this.bufferEl.classList.remove('hidden');
    if (this.bufferTimer) clearInterval(this.bufferTimer);
    let left = seconds;
    this.bufferTimer = setInterval(() => {
      left--;
      label.textContent = `${Math.max(0, left)} 秒后自动继续`;
      if (left <= 0) this.hideBuffer();
    }, 1000);
  }

  hideBuffer(): void {
    if (this.bufferTimer) clearInterval(this.bufferTimer);
    this.bufferTimer = undefined;
    this.bufferEl?.classList.add('hidden');
  }

  showNotice(message: string, durationMs = 4500): void {
    this.ensureHost();
    if (!this.toastEl) return;
    this.toastEl.textContent = message;
    this.toastEl.classList.remove('hidden');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastEl?.classList.add('hidden');
    }, durationMs);
  }

  destroy(): void {
    this.active = false;
    this.fallback = false;
    this.video = null;
    this.clear();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    document.removeEventListener('fullscreenchange', this.onFullscreen);
    this.host?.remove();
    this.host = null;
    this.shadow = null;
    this.wrap = null;
    this.cueEl = null;
    this.dragEl = null;
    this.dragStart = null;
    window.removeEventListener('pointermove', this.dragMove);
    try {
      chrome.storage.onChanged.removeListener(this.onStorageChanged);
    } catch {
      // ignore
    }
    this.srcEl = null;
    this.zhEl = null;
    this.zhTextEl = null;
    this.badgeEl = null;
    this.sourceBadgeEl = null;
    this.cacheCueIds.clear();
    this.toastEl = null;
    this.bufferEl = null;
    this.clearPlaceholder();
    this.hideBuffer();
    this.nativeStyle?.remove();
    this.nativeStyle = null;
    if (this.toastTimer) clearTimeout(this.toastTimer);
  }

  private storageKey(): string {
    return `fs-overlay-pos:${location.origin}`;
  }

  private loadCustomPosition(): void {
    try {
      void chrome.storage.local.get(this.storageKey()).then((value) => {
        const ratio = value[this.storageKey()]?.ratio;
        if (typeof ratio === 'number' && Number.isFinite(ratio)) {
          this.customRatio = ratio;
          this.lastKey = '';
        }
      }).catch(() => undefined);
    } catch {
      // content scripts may run in an unusual frame; keep default position
    }
  }

  private onDragStart(event: PointerEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (!this.cueEl) return;
    const rect = this.video?.getBoundingClientRect();
    if (!rect) return;
    this.dragStart = {
      y: event.clientY,
      ratio: this.customRatio ?? Math.min(0.9, Math.max(0.06, (rect.bottom - this.cueEl.getBoundingClientRect().bottom) / rect.height)),
    };
    this.dragEl?.setPointerCapture?.(event.pointerId);
    window.addEventListener('pointermove', this.dragMove);
    window.addEventListener('pointerup', this.dragEnd, { once: true });
  }

  private onDragMove(event: PointerEvent): void {
    if (!this.dragStart || !this.video) return;
    const rect = this.video.getBoundingClientRect();
    if (rect.height <= 0) return;
    const ratio = this.dragStart.ratio + (this.dragStart.y - event.clientY) / rect.height;
    this.customRatio = Math.max(-2, Math.min(2, ratio));
    this.lastKey = '';
  }

  private onDragEnd(): void {
    if (this.customRatio !== null) {
      try {
        void chrome.storage.local.set({ [this.storageKey()]: { ratio: this.customRatio } }).catch(() => undefined);
      } catch {
        // ignore
      }
    }
    this.dragStart = null;
    window.removeEventListener('pointermove', this.dragMove);
  }

  /* ------------------------------------------------------------------ */

  private ensureHost(): void {
    if (this.host) return;
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.dataset.fsOwner = this.owner;
    host.style.all = 'initial';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.append(style);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const cue = document.createElement('div');
    cue.className = 'cue hidden';
    const src = document.createElement('div');
    src.className = 'src';
    const zhLine = document.createElement('div');
    zhLine.className = 'zh';
    const zhText = document.createElement('span');
    zhText.className = 'zh-text';
    const sourceBadge = document.createElement('span');
    sourceBadge.className = 'source-badge live';
    sourceBadge.hidden = true;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.hidden = true;
    zhLine.append(zhText, sourceBadge, badge);
    const drag = document.createElement('div');
    drag.className = 'drag-handle';
    drag.title = '拖动字幕位置';
    drag.addEventListener('pointerdown', (event) => this.onDragStart(event));
    cue.append(src, zhLine, drag);

    const toast = document.createElement('div');
    toast.className = 'toast hidden';
    const buffer = document.createElement('div');
    buffer.className = 'buffer hidden';
    wrap.append(cue, toast, buffer);
    shadow.append(wrap);

    this.host = host;
    this.shadow = shadow;
    this.wrap = wrap;
    this.cueEl = cue;
    this.dragEl = drag;
    this.srcEl = src;
    this.zhEl = zhLine;
    this.zhTextEl = zhText;
    this.badgeEl = badge;
    this.sourceBadgeEl = sourceBadge;
    this.toastEl = toast;
    this.bufferEl = buffer;
    this.loadCustomPosition();
    try {
      chrome.storage.onChanged.addListener(this.onStorageChanged);
    } catch {
      // ignore
    }

    this.applySettings();
    this.reparent();
    document.addEventListener('fullscreenchange', this.onFullscreen);
  }

  private reparent(): void {
    if (!this.host) return;
    const fullscreen = document.fullscreenElement;
    const parent =
      fullscreen instanceof HTMLVideoElement
        ? (fullscreen.parentElement ?? document.documentElement)
        : (fullscreen ?? document.documentElement);
    if (this.host.parentElement !== parent) parent.append(this.host);
  }

  private applySettings(): void {
    if (!this.host || !this.cueEl) return;
    this.host.style.setProperty('--fs-opacity', String(this.settings.output.opacity));
    this.host.style.setProperty('--fs-size', '28px');
    this.ensureNativeHidden();
  }

  private ensureNativeHidden(): void {
    const shouldHide = this.active && this.settings.output.hideNative;
    if (!shouldHide) {
      this.nativeStyle?.remove();
      this.nativeStyle = null;
      return;
    }
    if (this.nativeStyle) return;
    const style = document.createElement('style');
    style.id = NATIVE_STYLE_ID;
    style.textContent = `
      .ytp-caption-window-container { opacity: 0 !important; }
      .ytp-caption-segment { opacity: 0 !important; }
      video::cue { opacity: 0 !important; }
    `;
    document.head?.append(style);
    this.nativeStyle = style;
  }

  private startLoop(): void {
    if (this.raf) return;
    const tick = () => {
      this.raf = requestAnimationFrame(tick);
      this.render();
    };
    this.raf = requestAnimationFrame(tick);
  }

  private setDebugCue(cue: Cue | undefined, isLive: boolean, pending: boolean): void {
    if (!this.host) return;
    const source = isLive ? 'live' : cue && this.cacheCueIds.has(cue.id) ? 'cache' : 'live';
    const start = isLive ? this.live[0]?.t0 : cue?.start;
    const end = isLive ? this.live[this.live.length - 1]?.t1 : cue?.end;
    this.host.dataset.fsVisible = '1';
    this.host.dataset.fsSource = source;
    this.host.dataset.fsStart = start !== undefined ? String(start) : '';
    this.host.dataset.fsEnd = end !== undefined ? String(end) : '';
    this.host.dataset.fsPending = pending ? '1' : '0';
  }

  private clearDebugCue(): void {
    if (!this.host) return;
    this.host.dataset.fsVisible = '0';
    delete this.host.dataset.fsSource;
    delete this.host.dataset.fsStart;
    delete this.host.dataset.fsEnd;
    delete this.host.dataset.fsPending;
  }

  private render(): void {
    if (!this.active || !this.cueEl) {
      this.hideCue();
      return;
    }
    let rect: { left: number; top: number; width: number; height: number; bottom: number; right: number };
    if (this.video) {
      const videoRect = this.video.getBoundingClientRect();
      if (videoRect.width < 40 || videoRect.height < 30) {
        this.hideCue();
        return;
      }
      rect = videoRect;
    } else if (this.fallback) {
      rect = {
        left: 0,
        top: 0,
        width: window.innerWidth,
        height: window.innerHeight,
        bottom: window.innerHeight,
        right: window.innerWidth,
      };
    } else {
      this.hideCue();
      return;
    }

    const now = performance.now();
    const liveVisible = this.live.length > 0 && now - this.liveAt < 15_000;
    const cue = this.video ? this.findCue(this.video.currentTime) : undefined;
    const showPlaceholder = !cue && !liveVisible && Boolean(this.placeholder);
    if (!cue && !liveVisible && !showPlaceholder) {
      this.hideCue();
      return;
    }
    // While paused keep the paused hint even when a cue/live line is showing:
    // render() already hides it behind them, and it must survive the 15 s live
    // window so the hint is still visible afterwards.
    const paused = Boolean(this.video?.paused) && !this.video?.ended;
    if ((cue || liveVisible) && !paused) this.clearPlaceholder();

    const fontPx = Math.round(
      Math.min(42, Math.max(16, rect.height * 0.038 * this.settings.output.fontScale)),
    );
    this.host?.style.setProperty('--fs-size', `${fontPx}px`);

    const isLive = !cue && liveVisible;
    const isPlaceholder = !cue && !liveVisible;
    const layout = this.settings.output.layout;
    const key = isPlaceholder
      ? `placeholder:${this.placeholder}:${layout}`
      : isLive
        ? `live:${this.live.map((line) => `${line.id}:${line.zh}:${line.status}`).join('|')}:${layout}`
        : `cue:${cue!.id}:${this.translated.get(cue!.id)?.zh ?? ''}:${
            this.translated.get(cue!.id)?.status ?? 'pending'
          }:${layout}`;
    if (isPlaceholder) this.clearDebugCue();
    else {
      this.setDebugCue(cue, isLive, isLive
        ? this.live.some((line) => line.status === 'pending')
        : cue
          ? this.translated.get(cue.id)?.status === 'pending'
          : false);
    }
    if (key !== this.lastKey) {
      this.lastKey = key;
      if (isPlaceholder) this.paintPlaceholder(this.placeholder ?? '');
      else this.paint(cue, isLive, layout);
    }

    const cueEl = this.cueEl;
    cueEl.classList.remove('hidden');
    cueEl.style.maxWidth = `${Math.max(220, Math.min(rect.width * 0.92, 1280))}px`;
    cueEl.style.left = `${rect.left + rect.width / 2}px`;
    if (this.customRatio !== null) {
      const cueHeight = cueEl.getBoundingClientRect().height || cueEl.offsetHeight || 1;
      const desired = window.innerHeight - rect.bottom + rect.height * this.customRatio;
      cueEl.style.top = 'auto';
      cueEl.style.bottom = `${clampOverlayBottom(desired, window.innerHeight, cueHeight)}px`;
    } else if (this.settings.output.position === 'top') {
      cueEl.style.top = `${Math.max(8, rect.top + 24)}px`;
      cueEl.style.bottom = 'auto';
    } else {
      cueEl.style.bottom = `${Math.max(8, window.innerHeight - rect.bottom + bottomSafeOffset(rect.height))}px`;
      cueEl.style.top = 'auto';
    }
  }

  private paintPlaceholder(text: string): void {
    if (!this.srcEl || !this.zhEl || !this.zhTextEl || !this.badgeEl || !this.sourceBadgeEl) return;
    this.srcEl.textContent = text;
    this.zhTextEl.textContent = '';
    this.badgeEl.hidden = true;
    this.sourceBadgeEl.hidden = true;
    this.zhEl.classList.remove('pending');
  }

  private paint(cue: Cue | undefined, isLive: boolean, layout: Layout): void {
    if (!this.srcEl || !this.zhEl || !this.zhTextEl || !this.badgeEl || !this.sourceBadgeEl) return;
    let source = '';
    let zh = '';
    let failed = false;

    if (isLive) {
      source = this.live.map((line) => line.source).join('\n');
      zh = this.live.map((line) => line.zh).join('\n');
      failed = this.live.some((line) => line.status === 'failed');
    } else if (cue) {
      source = cue.text;
      const hit = this.translated.get(cue.id);
      zh = hit?.zh ?? '';
      failed = hit?.status === 'failed';
    }

    const pending = isLive
      ? this.live.some((line) => line.status === 'pending')
      : cue
        ? this.translated.get(cue.id)?.status === 'pending'
        : false;
    this.sourceBadgeEl.hidden = !(isLive || cue);
    if (isLive) {
      this.sourceBadgeEl.textContent = pending ? '实时 · 翻译中' : '实时';
      this.sourceBadgeEl.className = 'source-badge live';
    } else if (cue) {
      const cached = this.cacheCueIds.has(cue.id);
      this.sourceBadgeEl.textContent = cached ? `缓存 ${cue.start.toFixed(1)}s` : '实时';
      this.sourceBadgeEl.className = `source-badge ${cached ? 'cache' : 'live'}`;
    }
    const status = failed ? 'failed' : pending ? 'pending' : (zh ? 'ok' : 'pending');
    const showSource = shouldShowSource(layout, status, zh, source);
    this.cueEl?.classList.toggle('compact', layout === 'compact');
    this.srcEl.textContent = showSource ? source : '';
    this.zhTextEl.textContent = layout === 'source' ? '' : (zh || (pending ? '翻译中…' : ''));
    this.zhEl.classList.toggle('pending', !zh && !failed);

    if (!zh && failed && layout !== 'source') {
      this.badgeEl.hidden = false;
      this.badgeEl.textContent = '未翻译';
    } else {
      this.badgeEl.hidden = true;
    }
  }

  private findCue(time: number): Cue | undefined {
    if (this.sortedCues.length === 0) return undefined;
    let lo = 0;
    let hi = this.sortedCues.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.sortedCues[mid]!.start <= time) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    for (let i = candidate; i >= Math.max(0, candidate - 2); i--) {
      const cue = this.sortedCues[i]!;
      if (time <= cue.end + 0.25) return cue;
    }
    return undefined;
  }

  private hideCue(): void {
    if (this.cueEl) this.cueEl.classList.add('hidden');
    this.clearDebugCue();
    this.lastKey = '';
  }

}
