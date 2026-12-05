import type {
  CaptionInfo,
  Cue,
  LiveLine,
  Mode,
  SessionStats,
  SessionState,
  SessionView,
  TranslatedCue,
  VideoInfo,
  SessionIntent,
  TrackCue,
  TrackRecord,
} from '../types';
import type { BackgroundToContent, OffscreenEvent } from '../lib/messaging/protocol';
import type { SessionDebug } from '../lib/messaging/protocol';
import { DEFAULT_VAD, sendToTab } from '../lib/messaging/protocol';
import type { Settings } from '../lib/settings/schema';
import type { Secrets } from '../lib/settings/store';
import { buildProviders } from '../lib/providers/registry';
import { TranslationService } from '../lib/translate/service';
import {
  dedupeOverlap,
  isChineseLanguage,
  isNoSpeech,
  looksChinese,
  normalizeWhitespace,
  truncateToApproxTokens,
} from '../lib/text';
import { log } from '../lib/log';
import { base64ToArrayBuffer } from '../lib/base64';
import { injectContent } from './inject';
import type { OffscreenManager } from './offscreen-manager';
import { getTrack, appendCue, patchCue, saveTrack, summary } from '../lib/track-store';
import { mediaKeyFor } from '../lib/media-key';

interface CueState {
  cue: Cue;
  status: 'pending' | 'inflight' | 'ok' | 'failed';
  attempts: number;
  lastAttempt?: number;
}

interface AsrItem {
  seq: number;
  wav: ArrayBuffer;
  t0: number;
  t1: number;
  generation: number;
}

interface Session {
  tabId: number;
  sessionId: string;
  mode: Mode;
  state: SessionState;
  startedAt: number;
  settings: Settings;
  service: TranslationService;
  frames: Map<number, VideoInfo>;
  activeFrameId?: number;
  lastVideoKey?: string;
  captionSource: CaptionInfo['source'];
  captionLanguage?: string;
  cues: Map<string, CueState>;
  currentTime: number;
  lastTime: number;
  paused: boolean;
  generation: number;
  audioActive: boolean;
  audioLevel: number;
  audioTimer?: ReturnType<typeof setTimeout>;
  noAudioTimer?: ReturnType<typeof setTimeout>;
  lastAudibleAt: number;
  noAudioNotified: boolean;
  fallbackTimer?: ReturnType<typeof setTimeout>;
  asrQueue: AsrItem[];
  asrInFlight: number;
  asrSeq: number;
  asrProcessing: boolean;
  liveLines: LiveLine[];
  lastAsrText: string;
  lastContext: string[];
  detail: string;
  stats: SessionStats;
  activeBatches: number;
  scheduling: boolean;
  lastScheduleAt: number;
  intent: SessionIntent;
  mediaKey?: string;
  track?: TrackRecord;
  captureStartVideoTime: number;
  autoPaused: boolean;
  userPaused: boolean;
  autoPauseUsed: boolean;
  lagSince: number;
  autoPauseTimer?: ReturnType<typeof setTimeout>;
  pauseReasons: Set<'user' | 'auto' | 'seek' | 'buffer'>;
  capturePaused: boolean;
  lastSeekFrom?: number;
  lastSeekTo?: number;
  audioLevelHistory: number[];
  lastSegmentAt?: number;
}

const MAX_ASR_QUEUE = 32;
const MAX_BATCH_CUES = 10;
const MAX_BATCH_CHARS = 1400;

/** Stable identity for "same video" checks. Title changes constantly on X/YouTube
 * and must not invalidate the cue table. */
function videoKey(video: VideoInfo): string {
  const src = (video.src ?? '').split('?')[0];
  return `${src}|${Math.round(video.duration)}`;
}

export class SessionManager {
  private session: Session | null = null;
  private closeTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly offscreen: OffscreenManager) {
    this.offscreen.onEvent((event) => this.handleOffscreenEvent(event));
  }

  get activeTabId(): number | undefined {
    return this.session?.tabId;
  }

  /** Warm up the offscreen document before the popup requests a stream id. */
  async prepare(): Promise<void> {
    await this.offscreen.ensure();
  }

  async start(
    tabId: number,
    streamId: string,
    mode: Mode,
    settings: Settings,
    secrets: Secrets,
    intent: SessionIntent = 'live',
    mediaKey?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    await this.stop(undefined, true);
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }

    const sessionId = crypto.randomUUID();
    const session = {} as Session;
    session.tabId = tabId;
    session.sessionId = sessionId;
    session.mode = mode;
    session.state = 'starting';
    session.startedAt = Date.now();
    session.settings = settings;
    session.frames = new Map();
    session.captionSource = 'none';
    session.cues = new Map();
    session.currentTime = 0;
    session.lastTime = 0;
    session.paused = false;
    session.generation = 0;
    session.audioActive = intent === 'live' && mode === 'audio';
    session.audioLevel = 0;
    session.lastAudibleAt = Date.now();
    session.noAudioNotified = false;
    session.asrQueue = [];
    session.asrInFlight = 0;
    session.asrSeq = 0;
    session.asrProcessing = false;
    session.liveLines = [];
    session.lastAsrText = '';
    session.lastContext = [];
    session.detail = '正在连接当前标签页…';
    session.activeBatches = 0;
    session.scheduling = false;
    session.lastScheduleAt = 0;
    session.intent = intent;
    session.mediaKey = mediaKey;
    session.captureStartVideoTime = 0;
    session.autoPaused = false;
    session.userPaused = false;
    session.autoPauseUsed = false;
    session.lagSince = 0;
    session.pauseReasons = new Set();
    session.capturePaused = false;
    session.audioLevelHistory = [];
    session.lastSegmentAt = undefined;
    session.stats = {
      startedAt: session.startedAt,
      translatedCues: 0,
      asrSegments: 0,
      policyFallbacks: 0,
      inputTokens: 0,
      outputTokens: 0,
      lastLatencyMs: 0,
    };
    session.service = new TranslationService(settings, secrets, sessionId, {
      onLocalFallback: () => {
        if (this.session === session) {
          this.notice(session, 'warn', 'policy.local_fallback', '云端多次拒绝，已切换到本地模型（较慢）');
        }
      },
    });

    this.session = session;
    if (intent === 'live' && mediaKey) {
      const existing = await getTrack(mediaKey);
      session.track =
        existing ??
        {
          version: 1,
          mediaKey,
          pageUrl: '',
          title: '',
          duration: 0,
          sourceLang: 'ja',
          targetLang: 'zh-CN',
          cues: [],
          processedChunks: [],
          status: 'partial',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
    }
    const needsAudio = intent !== 'cached';
    if (needsAudio && !streamId) {
      this.session = null;
      return { ok: false, error: '没有可用的标签页音频流' };
    }
    this.setDetail(session, needsAudio ? '正在启动音频捕获…' : '正在启动字幕模式…');

    try {
      if (needsAudio) {
        await this.offscreen.ensure();
        this.offscreen.post({
          type: 'capture.start',
          tabId,
          streamId,
          generation: 0,
          vad: DEFAULT_VAD,
        });
      }

      await injectContent(tabId);
      await this.send(session, {
        type: 'session.started',
        sessionId,
        settings,
        mode,
        intent,
      });

      if (!needsAudio) {
        if (intent === 'cached') {
          if (!mediaKey) {
            await this.stop(tabId, true);
            return { ok: false, error: '缺少视频缓存标识' };
          }
          const track = await getTrack(mediaKey);
          if (!track || track.cues.length === 0) {
            await this.stop(tabId, true);
            return { ok: false, error: '没有可用的缓存字幕' };
          }
          session.track = track;
          session.state = 'running';
          this.setBadge('ON');
          this.setDetail(session, `缓存播放 · ${track.cues.length} 条`);
        }
        session.state = 'running';
        this.setBadge('ON');
      }
      this.setDetail(session, '正在查找视频…');
      if (needsAudio) {
        session.fallbackTimer = setTimeout(() => {
          if (this.session !== session || session.activeFrameId !== undefined) return;
          session.activeFrameId = 0;
          session.detail = '未检测到视频元素，字幕显示在页面底部';
          void sendToTab(
            tabId,
            { type: 'overlay.activate', settings: session.settings },
            0,
          ).catch(() => undefined);
        }, 2500);
      }

      if (mode === 'captions') {
        setTimeout(() => {
          if (this.session !== session) return;
          if (session.captionSource === 'none') {
            this.notice(
              session,
              'warn',
              'captions.none',
              '未发现字幕轨；X 等无字幕视频请把模式改为“自动”或“只用音频识别”',
            );
          }
        }, 3500);
      }

      if (needsAudio) {
      session.noAudioTimer = setTimeout(() => {
        if (this.session !== session) return;
          if (session.userPaused || session.autoPaused) return;
          if (!session.audioActive || session.noAudioNotified) return;
          if (Date.now() - session.lastAudibleAt > 8000 && session.audioLevel < 0.002) {
            session.noAudioNotified = true;
            session.detail = '未检测到音频：视频可能静音或没有音轨';
            this.notice(
              session,
              'warn',
              'audio.silent',
              '未检测到音频，请确认视频已取消静音，且该视频有音轨',
            );
          }
        }, 10_000);
      }

      if (mode === 'auto' && needsAudio) {
        session.audioTimer = setTimeout(() => {
          if (this.session === session && session.captionSource === 'none') {
            session.audioActive = true;
            this.setDetail(session, '未发现字幕，已切换到音频识别');
            this.notice(session, 'info', 'audio.fallback', '未发现字幕轨，已启用音频识别（有延迟）');
          }
        }, 3000);
      } else if (mode === 'captions') {
        session.audioActive = false;
      }
      return { ok: true };
    } catch (err) {
      log('error', 'session.start_failed', { tabId, error: String(err) });
      await this.stop(tabId, true);
      return { ok: false, error: String(err instanceof Error ? err.message : err) };
    }
  }

  async stop(tabId?: number, silent = false): Promise<void> {
    const session = this.session;
    if (!session) {
      // An orphaned offscreen capture can survive a service-worker restart;
      // make an explicit stop idempotently release it.
      this.offscreen.post({ type: 'capture.stop' });
      return;
    }
    if (tabId !== undefined && session.tabId !== tabId) return;

    this.session = null;
    if (session.audioTimer) clearTimeout(session.audioTimer);
    if (session.fallbackTimer) clearTimeout(session.fallbackTimer);
    if (session.noAudioTimer) clearTimeout(session.noAudioTimer);
    if (session.autoPauseTimer) clearTimeout(session.autoPauseTimer);
    session.pauseReasons.clear();
    session.service.stop();
    this.offscreen.post({ type: 'capture.stop' });

    // Even a "silent" stop must tear down the old tab's overlay; otherwise
    // switching videos/tabs leaves a frozen subtitle layer and hidden native captions.
    await this.send(session, { type: 'session.stopped' }).catch(() => undefined);
    this.setBadge('');
    log('info', 'session.stopped', { tabId: session.tabId });

    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      if (!this.session) void this.offscreen.close();
    }, 4000);
  }

  applySettings(settings: Settings, secrets: Secrets): void {
    const session = this.session;
    if (!session) return;
    session.settings = settings;
    session.service.updateSettings(settings, secrets);
    session.mode = settings.pipeline.mode;
    if (session.mode === 'audio') session.audioActive = true;
    if (session.mode === 'captions') session.audioActive = false;
    if (session.mode === 'auto' && session.captionSource !== 'none') session.audioActive = false;
    void this.send(session, { type: 'settings.updated', settings }).catch(() => undefined);
    if (session.mode !== 'audio') this.schedule(session);
  }

  view(settings?: Settings, secrets?: Secrets): SessionView {
    const session = this.session;
    if (!session) {
      const built = settings && secrets ? buildProviders(settings, secrets) : null;
      const providers = built
        ? [...built.translation, ...built.asr].map((b) => ({
            id: b.config.id,
            label: b.config.label,
            kind: b.config.kind,
            ok: b.skippedReason ? false : null,
            skippedReason: b.skippedReason,
          }))
        : [];
      return { active: false, state: 'idle', providers };
    }

    const usage = session.service.getUsage();
    session.stats.inputTokens = usage.inputTokens;
    session.stats.outputTokens = usage.outputTokens;
    session.stats.lastLatencyMs = usage.lastLatencyMs;
    session.stats.policyFallbacks = session.service.getPolicyFailures();

    return {
      active: true,
      tabId: session.tabId,
      state: session.state,
      mode: session.mode,
      captionSource: session.captionSource,
      detail: session.detail,
      stats: { ...session.stats },
      providers: session.service.getProviderStatuses(),
      audioLevel: session.audioLevel,
      startedAt: session.startedAt,
      intent: session.intent,
      track: session.track ? summary(session.track) : undefined,
      autoPaused: session.autoPaused,
      buffering: session.autoPaused,
    };
  }

  debugSnapshot(): SessionDebug | undefined {
    const session = this.session;
    if (!session) return undefined;
    return {
      intent: session.intent,
      state: session.state,
      tabId: session.tabId,
      detail: session.detail,
      audioActive: session.audioActive,
      audioLevel: session.audioLevel,
      asrQueue: session.asrQueue.length,
      asrInFlight: session.asrInFlight,
      autoPaused: session.autoPaused,
      userPaused: session.userPaused,
      captureStartVideoTime: session.captureStartVideoTime,
      capturePaused: session.capturePaused,
      pauseReasons: [...session.pauseReasons],
      generation: session.generation,
      lastSeekFrom: session.lastSeekFrom,
      lastSeekTo: session.lastSeekTo,
      lastAudibleAt: session.lastAudibleAt,
      audioLevelHistory: [...session.audioLevelHistory],
      lastSegmentAt: session.lastSegmentAt,
      stats: { ...session.stats },
      providers: session.service.getProviderStatuses(),
      track: session.track ? summary(session.track) : undefined,
    };
  }

  continuePlayback(): void {
    const session = this.session;
    if (!session || !session.autoPaused) return;
    if (session.autoPauseTimer) clearTimeout(session.autoPauseTimer);
    session.autoPauseTimer = undefined;
    this.resumeAfterAutoPause(session);
  }

  handleContentMessage(message: unknown, sender: chrome.runtime.MessageSender): void {
    const session = this.session;
    const tabId = sender.tab?.id;
    if (!session || tabId === undefined || session.tabId !== tabId) return;
    const frameId = sender.frameId ?? 0;

    if (!message || typeof message !== 'object') return;
    const msg = message as {
      type: string;
      video?: VideoInfo;
      captions?: CaptionInfo;
      cues?: Cue[];
      currentTime?: number;
      paused?: boolean;
      rate?: number;
      generation?: number;
      notice?: { level: 'info' | 'warn' | 'error'; code: string; message: string };
    };

    switch (msg.type) {
      case 'content.ready': {
        if (msg.video) this.updateFrame(session, frameId, msg.video);
        this.chooseFrame(session);
        if (
          session.intent === 'live' &&
          msg.video &&
          (session.captureStartVideoTime === 0 || session.captureStartVideoTime < msg.video.currentTime - 1)
        ) {
          session.captureStartVideoTime = msg.video.currentTime;
        }
        if (session.intent === 'live' && msg.video && !session.track) {
          void this.ensureTrack(session, msg.video);
        }
        if (msg.captions && frameId === session.activeFrameId) {
          this.updateCaptionSource(session, msg.captions);
        }
        this.setDetail(session, this.describe(session));
        if (session.track?.cues.length) void this.sendTrack(session);
        break;
      }
      case 'content.video': {
        if (msg.video) this.updateFrame(session, frameId, msg.video);
        this.chooseFrame(session);
        break;
      }
      case 'content.captionSource': {
        if (msg.captions && frameId === session.activeFrameId) {
          this.updateCaptionSource(session, msg.captions);
          this.setDetail(session, this.describe(session));
        }
        break;
      }
      case 'content.cues': {
        if (frameId !== session.activeFrameId) break;
        if (session.mode === 'audio') break;
        this.handleCues(session, msg.cues ?? []);
        break;
      }
      case 'content.time': {
        if (frameId !== session.activeFrameId) break;
        this.handleTime(session, msg.currentTime ?? 0, Boolean(msg.paused), msg.rate ?? 1);
        break;
      }
      case 'content.seek': {
        if (frameId !== session.activeFrameId) break;
        this.handleSeek(session);
        break;
      }
      case 'content.notice': {
        if (msg.notice) {
          log('warn', 'content.notice', msg.notice);
        }
        break;
      }
      default:
        break;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Offscreen events                                                   */
  /* ------------------------------------------------------------------ */

  private handleOffscreenEvent(event: OffscreenEvent): void {
    const session = this.session;
    if (!session) return;

    switch (event.type) {
      case 'capture.started':
        session.state = 'running';
        if (!session.captureStartVideoTime) {
          session.captureStartVideoTime = session.currentTime;
        }
        this.setBadge('ON');
        this.setDetail(session, session.mode === 'audio' ? '音频识别中…' : '正在查找视频…');
        break;
      case 'capture.error':
        session.state = 'error';
        this.setDetail(session, event.message);
        this.notice(session, 'error', event.code, event.message);
        break;
      case 'capture.ended':
        void this.stop(session.tabId);
        break;
      case 'audio.level':
        session.audioLevel = event.rms;
        session.audioLevelHistory.push(event.rms);
        if (session.audioLevelHistory.length > 20) session.audioLevelHistory.shift();
        if (event.rms > 0.001) session.lastAudibleAt = Date.now();
        break;
      case 'audio.segment':
        if (event.tabId !== session.tabId) break;
        this.handleAudioSegment(session, event);
        break;
      default:
        break;
    }
  }

  private handleAudioSegment(
    session: Session,
    event: Extract<OffscreenEvent, { type: 'audio.segment' }>,
  ): void {
    if (!session.audioActive || session.mode === 'captions') return;
    if (event.generation !== session.generation) return;
    session.lastAudibleAt = Date.now();
    session.lastSegmentAt = Date.now();

    const start = session.captureStartVideoTime + event.t0;
    const end = session.captureStartVideoTime + event.t1;
    if (this.cachedCovers(session, start, end)) {
      log('debug', 'audio.segment.cached', { start, end });
      return;
    }

    const wav = base64ToArrayBuffer(event.wavBase64);
    log('debug', 'audio.segment.received', {
      wavBytes: wav.byteLength,
      generation: event.generation,
    });
    session.asrQueue.push({
      seq: event.seq,
      wav,
      t0: event.t0,
      t1: event.t1,
      generation: event.generation,
    });
    if (session.asrQueue.length > MAX_ASR_QUEUE) {
      session.state = 'degraded';
      this.setDetail(session, '识别速度跟不上，字幕可能落后');
    }
    void this.processAsr(session);
  }

  private async processAsr(session: Session): Promise<void> {
    if (session.asrProcessing) return;
    session.asrProcessing = true;
    try {
      while (
        this.session === session &&
        session.asrQueue.length > 0 &&
        session.asrInFlight < 1
      ) {
        const item = session.asrQueue.shift()!;
        session.asrInFlight++;
        void this.transcribeOne(session, item).finally(() => {
          session.asrInFlight--;
          if (this.session === session) void this.processAsr(session);
        });
      }
    } finally {
      session.asrProcessing = false;
    }
  }

  private cachedCovers(session: Session, start: number, end: number): boolean {
    if (!session.track || end <= start) return false;
    return session.track.cues.some((cue) => {
      if (cue.status !== 'ok' && cue.status !== 'source') return false;
      const overlap = Math.min(end, cue.end) - Math.max(start, cue.start);
      return overlap >= (end - start) * 0.6;
    });
  }

  private async transcribeOne(session: Session, item: AsrItem): Promise<void> {
    const prompt = truncateToApproxTokens(session.lastContext.at(-1) ?? '', 160);
    const result = await session.service.transcribe(item.wav, {
      language: 'ja',
      prompt,
    });
    if (this.session !== session || item.generation !== session.generation) return;
    if (!result) {
      session.state = 'degraded';
      this.setDetail(session, '语音识别不可用，请检查 Groq Key 与网络');
      this.notice(session, 'warn', 'asr.unavailable', '语音识别不可用：Groq Key 无效或网络不可达');
      return;
    }

    const text = normalizeWhitespace(result.text);
    if (!text || isNoSpeech(text)) return;
    const deduped = dedupeOverlap(session.lastAsrText, text);
    if (!deduped) return;
    session.lastAsrText = text;
    session.lastContext = [deduped];

    const id = `live-${item.seq}`;
    const start = Math.max(0, session.captureStartVideoTime + item.t0);
    const end = Math.max(start + 0.1, session.captureStartVideoTime + item.t1);
    const sourceIsChinese = result.language ? isChineseLanguage(result.language) : looksChinese(deduped);

    // First pass: show the Japanese source immediately, before translation.
    const pending: LiveLine = {
      id,
      source: deduped,
      zh: '',
      t0: item.t0,
      t1: item.t1,
      status: sourceIsChinese ? 'source' : 'pending',
    };
    this.upsertLive(session, pending);
    if (session.track) {
      const cue: TrackCue = {
        id,
        start,
        end,
        src: deduped,
        zh: sourceIsChinese ? deduped : '',
        status: sourceIsChinese ? 'source' : 'pending',
      };
      void appendCue(session.track, cue);
    }
    session.stats.asrSegments++;
    this.sendLive(session);

    let zh = '';
    let status: LiveLine['status'] = 'source';
    if (!sourceIsChinese) {
      const startedAt = Date.now();
      const hit = await session.service.translateText(deduped, []);
      if (this.session !== session || item.generation !== session.generation) return;
      zh = hit.zh;
      status = hit.status;
      session.stats.lastLatencyMs = Date.now() - startedAt;
    } else {
      zh = deduped;
    }

    this.upsertLive(session, {
      ...pending,
      zh: zh || '',
      status,
    });
    if (session.track) {
      void patchCue(session.track, id, { zh, status });
    }
    session.stats.translatedCues++;
    session.state = status === 'failed' ? 'degraded' : 'running';
    this.sendLive(session);
  }

  private upsertLive(session: Session, line: LiveLine): void {
    const index = session.liveLines.findIndex((item) => item.id === line.id);
    if (index >= 0) session.liveLines[index] = line;
    else session.liveLines.push(line);
    if (session.liveLines.length > 2) session.liveLines = session.liveLines.slice(-2);
  }

  /* ------------------------------------------------------------------ */
  /* Captions / translation                                             */
  /* ------------------------------------------------------------------ */

  private handleCues(session: Session, cues: Cue[]): void {
    if (cues.length === 0) return;
    let added = false;
    const direct: TranslatedCue[] = [];

    for (const cue of cues) {
      if (!cue.text.trim()) continue;
      const existing = session.cues.get(cue.id);
      if (existing) continue;

      const cueIsChinese =
        cue.lang && cue.lang !== 'auto'
          ? isChineseLanguage(cue.lang)
          : looksChinese(cue.text);
      if (cueIsChinese && session.settings.pipeline.targetLang.startsWith('zh')) {
        session.cues.set(cue.id, { cue, status: 'ok', attempts: 0 });
        direct.push({ id: cue.id, zh: cue.text, status: 'source' });
      } else {
        session.cues.set(cue.id, { cue, status: 'pending', attempts: 0 });
        added = true;
      }
    }

    if (direct.length > 0) {
      void this.send(session, { type: 'subtitles.upsert', cues: direct }).catch(() => undefined);
    }
    if (added) {
      session.state = 'running';
      this.schedule(session);
    }
  }

  private handleTime(session: Session, currentTime: number, paused: boolean, rate: number): void {
    let didSeek = false;
    if (Number.isFinite(currentTime)) {
      if (session.lastTime > 0 && Math.abs(currentTime - session.lastTime) > 3) {
        this.handleSeek(session);
        didSeek = true;
      }
      session.currentTime = currentTime;
      session.lastTime = currentTime;
    }
    session.paused = paused;
    session.userPaused = paused && !session.autoPaused;
    if (paused && !session.autoPaused) session.pauseReasons.add('user');
    else session.pauseReasons.delete('user');
    if (didSeek) {
      if (session.autoPauseTimer) clearTimeout(session.autoPauseTimer);
      session.autoPauseTimer = undefined;
      session.autoPaused = false;
      session.pauseReasons.delete('auto');
      session.pauseReasons.delete('seek');
      session.captureStartVideoTime = currentTime;
      session.lastSeekTo = currentTime;
      session.lagSince = 0;
      if (paused) session.pauseReasons.add('user');
      else session.pauseReasons.delete('user');
    }
    this.reconcileCapture(session);
    if (rate > 1.6 && session.audioActive) {
      this.setDetail(session, `当前 ${rate.toFixed(1)}x 倍速，语音识别质量可能下降`);
    }
    this.schedule(session);
    this.maybeAutoPause(session);
  }

  private reconcileCapture(session: Session): void {
    const shouldPause = session.pauseReasons.size > 0;
    if (shouldPause === session.capturePaused) return;
    session.capturePaused = shouldPause;
    this.offscreen.post({ type: shouldPause ? 'capture.pause' : 'capture.resume' });
    log('info', shouldPause ? 'capture.pause' : 'capture.resume', {
      reasons: [...session.pauseReasons],
      at: session.currentTime,
    });
  }

  private maybeAutoPause(session: Session): void {
    if (
      session.intent !== 'live' ||
      !session.settings.ui.autoPause ||
      session.autoPaused ||
      session.userPaused ||
      session.autoPauseUsed ||
      session.paused
    ) {
      session.lagSince = 0;
      return;
    }
    // Do not pause just because no subtitle cue exists yet. Only back off when
    // there is actually audio waiting for ASR/translation.
    if (session.asrQueue.length === 0 && session.asrInFlight === 0 && !session.asrProcessing) {
      session.lagSince = 0;
      return;
    }
    const frontier = Math.max(
      session.captureStartVideoTime,
      ...(session.track?.cues ?? [])
        .filter((cue) => cue.end > session.captureStartVideoTime)
        .map((cue) => cue.end),
    );
    const lag = session.currentTime - frontier;
    if (lag <= 2.5) {
      session.lagSince = 0;
      return;
    }
    if (!session.lagSince) {
      session.lagSince = Date.now();
      return;
    }
    if (Date.now() - session.lagSince < 1500) return;

    session.autoPaused = true;
    session.autoPauseUsed = true;
    session.lagSince = 0;
    session.pauseReasons.add('auto');
    this.reconcileCapture(session);
    void sendToTab(
      session.tabId,
      { type: 'playback.control', action: 'pause', reason: 'subtitles' },
      session.activeFrameId,
    ).catch(() => undefined);
    this.setDetail(session, '字幕生成落后，已暂停；5 秒后自动继续');
    session.autoPauseTimer = setTimeout(() => {
      if (this.session === session) this.resumeAfterAutoPause(session);
    }, 5000);
  }

  private resumeAfterAutoPause(session: Session): void {
    if (!session.autoPaused) return;
    session.autoPaused = false;
    session.autoPauseTimer = undefined;
    session.pauseReasons.delete('auto');
    session.captureStartVideoTime = session.currentTime;
    this.reconcileCapture(session);
    void sendToTab(
      session.tabId,
      { type: 'playback.control', action: 'resume', reason: 'subtitles' },
      session.activeFrameId,
    ).catch(() => undefined);
    this.setDetail(session, '继续播放，字幕可能落后');
  }

  private handleSeek(session: Session): void {
    if (session.autoPauseTimer) clearTimeout(session.autoPauseTimer);
    session.autoPauseTimer = undefined;
    session.autoPaused = false;
    session.pauseReasons.delete('auto');
    session.pauseReasons.delete('seek');
    session.lastSeekFrom = session.currentTime;
    session.generation++;
    log('warn', 'seek', { from: session.currentTime, generation: session.generation });
    session.lastAsrText = '';
    session.liveLines = [];
    session.asrQueue = [];
    this.offscreen.post({ type: 'capture.generation', generation: session.generation });
    void this.send(session, { type: 'subtitles.clear' }).catch(() => undefined);
    // Rehydrate the overlay from the cache immediately after a seek.
    void this.sendTrack(session);
    this.schedule(session);
  }

  private schedule(session: Session): void {
    if (this.session !== session) return;
    if (session.mode === 'audio') return;
    if (session.captionSource === 'none' || session.activeFrameId === undefined) return;
    if (session.scheduling) return;
    session.lastScheduleAt = Date.now();
    session.scheduling = true;
    try {
      const max = Math.max(1, session.settings.pipeline.maxConcurrent);
      while (session.activeBatches < max) {
        const batch = this.pickBatch(session);
        if (batch.length === 0) break;
        session.activeBatches++;
        for (const state of batch) state.status = 'inflight';
        void this.runBatch(session, batch);
      }
    } finally {
      session.scheduling = false;
    }
  }

  private pickBatch(session: Session): CueState[] {
    const now = session.lastTime || 0;
    const end = now + Math.max(15, session.settings.pipeline.prefetchAheadSec);
    const start = now > 8 ? now - 8 : 0;
    const candidates = [...session.cues.values()]
      .filter((state) => {
        if (state.status === 'ok' || state.status === 'inflight') return false;
        if (state.cue.start < start || state.cue.start > end) return false;
        if (state.status === 'failed') {
          return state.attempts < 2 && Date.now() - (state.lastAttempt ?? 0) > 15_000;
        }
        return true;
      })
      .sort((a, b) => a.cue.start - b.cue.start);

    const batch: CueState[] = [];
    let chars = 0;
    for (const state of candidates) {
      if (batch.length >= MAX_BATCH_CUES) break;
      if (chars + state.cue.text.length > MAX_BATCH_CHARS && batch.length > 0) break;
      batch.push(state);
      chars += state.cue.text.length;
    }
    return batch;
  }

  private async runBatch(session: Session, batch: CueState[]): Promise<void> {
    const context = this.contextBefore(session, batch[0]?.cue);
    try {
      const result = await session.service.translateCues(
        batch.map((state) => state.cue),
        context,
      );
      if (this.session !== session) return;

      const updates: TranslatedCue[] = [];
      for (const state of batch) {
        const hit = result.get(state.cue.id);
        if (hit && hit.status === 'ok' && hit.zh) {
          state.status = 'ok';
          state.attempts++;
          session.stats.translatedCues++;
          updates.push({
            id: state.cue.id,
            zh: hit.zh,
            status: 'ok',
            provider: hit.provider,
          });
        } else {
          state.status = 'failed';
          state.attempts++;
          state.lastAttempt = Date.now();
          updates.push({
            id: state.cue.id,
            zh: session.settings.contentPolicy.showOriginalOnFail ? '' : state.cue.text,
            status: 'failed',
          });
        }
      }

      if (updates.length > 0) {
        await this.send(session, { type: 'subtitles.upsert', cues: updates }).catch(() => undefined);
      }
      if (session.service.consumeLocalFallbackNotice()) {
        this.notice(session, 'warn', 'policy.local_fallback', '云端多次拒绝，已切换到本地模型（较慢）');
      }
    } catch (err) {
      log('warn', 'translate.batch_failed', { error: String(err) });
      for (const state of batch) {
        state.status = 'failed';
        state.attempts++;
        state.lastAttempt = Date.now();
      }
    } finally {
      session.activeBatches = Math.max(0, session.activeBatches - 1);
      if (this.session === session) this.schedule(session);
    }
  }

  private contextBefore(session: Session, cue?: Cue): string[] {
    if (!cue) return [];
    const all = [...session.cues.values()].sort((a, b) => a.cue.start - b.cue.start);
    const index = all.findIndex((state) => state.cue.id === cue.id);
    if (index <= 0) return [];
    return all
      .slice(Math.max(0, index - 2), index)
      .map((state) => state.cue.text);
  }

  /* ------------------------------------------------------------------ */
  /* Frame election / helpers                                           */
  /* ------------------------------------------------------------------ */

  private updateFrame(session: Session, frameId: number, video: VideoInfo): void {
    session.frames.set(frameId, video);
    if (session.track) {
      session.track.duration = video.duration || session.track.duration;
      session.track.pageUrl = video.pageUrl ?? session.track.pageUrl;
      session.track.title = video.title ?? session.track.title;
      if (video.ended && session.track.cues.length > 0) {
        session.track.status = 'complete';
        void saveTrack(session.track);
      }
    }
    const key = videoKey(video);
    if (session.activeFrameId === frameId && session.lastVideoKey && session.lastVideoKey !== key) {
      session.cues.clear();
      session.liveLines = [];
      session.generation++;
      this.offscreen.post({ type: 'capture.generation', generation: session.generation });
      void this.send(session, { type: 'subtitles.clear' }).catch(() => undefined);
    }
    if (session.activeFrameId === frameId || session.activeFrameId === undefined) {
      session.lastVideoKey = key;
    }
  }

  private chooseFrame(session: Session): void {
    let bestId: number | undefined;
    let bestArea = 0;
    for (const [frameId, video] of session.frames) {
      const area = Math.max(0, video.area || video.width * video.height);
      if (area > bestArea) {
        bestArea = area;
        bestId = frameId;
      }
    }
    if (bestId === undefined) return;

    if (session.activeFrameId === bestId) {
      const video = session.frames.get(bestId);
      if (video) session.lastVideoKey = videoKey(video);
      return;
    }

    if (session.fallbackTimer) {
      clearTimeout(session.fallbackTimer);
      session.fallbackTimer = undefined;
    }
    const old = session.activeFrameId;
    session.activeFrameId = bestId;
    session.cues.clear();
    session.liveLines = [];
    session.generation++;
    this.offscreen.post({ type: 'capture.generation', generation: session.generation });

    if (old !== undefined) {
      void sendToTab(session.tabId, { type: 'overlay.deactivate' }, old).catch(() => undefined);
    }
    void sendToTab(
      session.tabId,
      { type: 'overlay.activate', settings: session.settings },
      bestId,
    ).catch(() => undefined);
  }

  private updateCaptionSource(session: Session, captions: CaptionInfo): void {
    session.captionSource = captions.source;
    session.captionLanguage = captions.language;
    if (captions.source !== 'none') {
      if (session.mode !== 'audio') {
        session.audioActive = false;
        session.liveLines = [];
        this.setDetail(session, this.describe(session));
        this.schedule(session);
      }
    } else if (session.intent === 'live' && session.mode !== 'captions') {
      session.audioActive = true;
    }
  }

  private describe(session: Session): string {
    if (session.captionSource === 'youtube') {
      return `字幕轨：YouTube${session.captionLanguage ? ` (${session.captionLanguage})` : ''}`;
    }
    if (session.captionSource === 'track') {
      return `字幕轨：页面 TextTrack${session.captionLanguage ? ` (${session.captionLanguage})` : ''}`;
    }
    if (session.captionSource === 'dom') return '字幕轨：页面 DOM 字幕';
    if (session.mode === 'captions') return '未发现字幕轨';
    return session.audioActive ? '音频识别中…' : '正在查找字幕…';
  }

  private setDetail(session: Session, detail: string): void {
    session.detail = detail;
  }

  private sendLive(session: Session): void {
    void this.send(session, {
      type: 'subtitles.live',
      lines: session.liveLines,
    }).catch(() => undefined);
  }

  private async sendTrack(session: Session): Promise<void> {
    if (!session.track || session.activeFrameId === undefined) return;
    await sendToTab(
      session.tabId,
      { type: 'subtitles.track', cues: session.track.cues },
      session.activeFrameId,
    ).catch(() => undefined);
  }

  private async ensureTrack(session: Session, video: VideoInfo): Promise<void> {
    if (session.track) return;
    const key = await mediaKeyFor(video);
    if (this.session !== session) return;
    session.mediaKey = key;
    const existing = await getTrack(key);
    session.track =
      existing ?? {
        version: 1,
        mediaKey: key,
        pageUrl: video.pageUrl ?? '',
        title: video.title ?? '',
        duration: video.duration || 0,
        sourceLang: 'ja',
        targetLang: 'zh-CN',
        cues: [],
        processedChunks: [],
        status: 'partial',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
  }

  private async send(session: Session, message: BackgroundToContent): Promise<void> {
    if (
      session.activeFrameId === undefined &&
      message.type !== 'session.started' &&
      message.type !== 'session.stopped'
    ) {
      return;
    }
    const frameId = message.type === 'session.started' || message.type === 'session.stopped'
      ? undefined
      : session.activeFrameId;
    try {
      await sendToTab(session.tabId, message, frameId);
    } catch (err) {
      log('debug', 'tab.send_failed', { type: message.type, error: String(err) });
    }
  }

  private notice(
    session: Session,
    level: 'info' | 'warn' | 'error',
    code: string,
    message: string,
  ): void {
    log(level, code, { message });
    void this.send(session, { type: 'notice', notice: { level, code, message } }).catch(
      () => undefined,
    );
  }

  private setBadge(text: string): void {
    void chrome.action.setBadgeText({ text }).catch(() => undefined);
    if (text) {
      void chrome.action.setBadgeBackgroundColor({ color: text === 'ON' ? '#16a34a' : '#dc2626' }).catch(
        () => undefined,
      );
    }
  }
}
