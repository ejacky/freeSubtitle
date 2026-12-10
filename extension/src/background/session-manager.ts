import type {
  LiveLine,
  SessionIntent,
  SessionView,
  TrackCue,
  TrackRecord,
  VideoInfo,
} from '../types';
import type { BackgroundToContent, OffscreenEvent } from '../lib/messaging/protocol';
import { sendToTab } from '../lib/messaging/protocol';
import type { Settings } from '../lib/settings/schema';
import type { Secrets } from '../lib/settings/store';
import { TranslationService } from '../lib/translate/service';
import { dedupeOverlap, isNoSpeech, normalizeWhitespace, truncateToApproxTokens } from '../lib/text';
import { log } from '../lib/log';
import { base64ToArrayBuffer } from '../lib/base64';
import { injectContent, injectFrameContent } from './inject';
import type { OffscreenManager } from './offscreen-manager';
import { getTrack, summary } from '../lib/track-store';
import { trackWriters } from '../lib/track-writer-registry';
import { LivePipeline, type PipelineTask } from '../lib/live-pipeline';
import { saveSegment, saveTranslation } from '../lib/backlog-store';
import { syncBackfillAlarm } from './backfill';
import { PROMPT_VERSION } from '../lib/translate/prompt';
import { mediaKeyFor } from '../lib/media-key';
import { selectFrame } from '../lib/frame-selection';
import { isNoopSeek } from '../lib/seek';
import { computeBeginResume, shouldAcceptSegment, TIMELINE_VERSION } from '../lib/capture-session';
import {
  CAPTURE_UNANCHORED,
  anchorCaptureTime,
  canAnchorFromVideo,
  computeSegmentAnchor,
  computeSegmentWindow,
  isCaptureAnchored,
  reanchorValue,
} from '../lib/capture-clock';
import { REALTIME_ASR, REALTIME_ASR_PROFILE, REALTIME_PROMPT_CHARS } from '../lib/asr/realtime';

interface Session {
  tabId: number;
  sessionId: string;
  intent: SessionIntent;
  state: SessionView['state'];
  startedAt: number;
  settings: Settings;
  service: TranslationService;
  frames: Map<number, VideoInfo>;
  activeFrameId?: number;
  frameEpoch: number;
  activationQueue: Promise<void>;
  mediaKey?: string;
  topPageUrl?: string;
  track?: TrackRecord;
  currentTime: number;
  lastTime: number;
  paused: boolean;
  generation: number;
  audioActive: boolean;
  audioLevel: number;
  lastAudibleAt: number;
  noAudioNotified: boolean;
  audioTimer?: ReturnType<typeof setTimeout>;
  noAudioTimer?: ReturnType<typeof setTimeout>;
  fallbackTimer?: ReturnType<typeof setTimeout>;
  pipeline: LivePipeline;
  liveLines: LiveLine[];
  lastAsrText: string;
  lastContext: string[];
  detail: string;
  stats: SessionView['stats'] & {};
  captureStartVideoTime: number;
  timeKnown: boolean;
  /** The audio clock has started; anchoring must not use a later video sample. */
  captureStarted: boolean;
  /** A segment already ran on a 0-based clock; never anchor from a late sample. */
  untimed: boolean;
  captureEpoch: number;
  pauseReasons: Set<'user' | 'auto' | 'seek' | 'buffer'>;
  capturePaused: boolean;
  capturePauseTimer?: ReturnType<typeof setTimeout>;
  autoPaused: boolean;
  userPaused: boolean;
  autoPauseUsed: boolean;
  lagSince: number;
  autoPauseTimer?: ReturnType<typeof setTimeout>;
  lastSeekFrom?: number;
  lastSeekTo?: number;
  lastSeekAt?: number;
  audioLevelHistory: number[];
  lastSegmentAt?: number;
  /** Resolves the stop-time capture.flush wait when the ack arrives. */
  flushWaiter?: () => void;
}

/** Live translations are best-effort: a slow provider must not stall the queue. */
const LIVE_TRANSLATE_TIMEOUT_MS = 5_000;

export class SessionManager {
  private session: Session | null = null;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private readonly writer = trackWriters.writer;

  constructor(private readonly offscreen: OffscreenManager) {
    this.offscreen.onEvent((event) => this.handleOffscreenEvent(event));
  }

  get activeTabId(): number | undefined {
    return this.session?.tabId;
  }

  async prepare(): Promise<void> {
    await this.offscreen.ensure();
  }

  async start(
    tabId: number,
    streamId: string,
    intent: SessionIntent,
    settings: Settings,
    secrets: Secrets,
    mediaKey?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    await this.stop(undefined, true);
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }

    const sessionId = crypto.randomUUID();
    if (mediaKey && intent === 'live') {
      // The background backfill may still hold this key after a tick started.
      const free = await trackWriters.waitFree(mediaKey);
      if (!free || !trackWriters.claim(mediaKey, sessionId)) {
        log('warn', 'track.lease_busy', { mediaKey, holder: trackWriters.holder(mediaKey) });
        return { ok: false, error: '缓存正在后台补全，请稍后重试' };
      }
    }
    const startedAt = Date.now();
    const topPageUrl = await chrome.tabs.get(tabId).then((tab) => tab.url).catch(() => undefined);
    const session: Session = {
      tabId,
      sessionId,
      intent,
      state: 'starting',
      startedAt,
      settings,
      service: new TranslationService(settings, secrets, sessionId),
      frames: new Map(),
      frameEpoch: 0,
      activationQueue: Promise.resolve(),
      mediaKey,
      topPageUrl,
      currentTime: 0,
      lastTime: 0,
      paused: false,
      generation: 0,
      audioActive: intent === 'live',
      audioLevel: 0,
      lastAudibleAt: startedAt,
      noAudioNotified: false,
      pipeline: null as unknown as LivePipeline,
      liveLines: [],
      lastAsrText: '',
      lastContext: [],
      detail: intent === 'live' ? '正在启动音频捕获…' : '正在加载缓存…',
      stats: {
        startedAt,
        translatedCues: 0,
        asrSegments: 0,
        policyFallbacks: 0,
        inputTokens: 0,
        outputTokens: 0,
        lastLatencyMs: 0,
        unanchoredCount: 0,
        staleSegmentCount: 0,
        selfHealedCount: 0,
        untimedCount: 0,
      },
      captureStartVideoTime: CAPTURE_UNANCHORED,
      timeKnown: false,
      captureStarted: false,
      untimed: false,
      captureEpoch: 0,
      pauseReasons: new Set(),
      capturePaused: false,
      autoPaused: false,
      userPaused: false,
      autoPauseUsed: false,
      lagSince: 0,
      audioLevelHistory: [],
    };
    this.session = session;
    session.pipeline = this.createPipeline(session);

    if (mediaKey) {
      const providerModel = settings.providers.translation.find(
        (provider) => provider.id === settings.translationProvider,
      )?.model;
      session.track =
        (await getTrack(mediaKey, {
          promptVersion: PROMPT_VERSION,
          providerModel,
          asrProfile: REALTIME_ASR_PROFILE,
          timelineVersion: TIMELINE_VERSION,
        })) ?? {
          version: 2,
          asrProfile: REALTIME_ASR_PROFILE,
          timelineVersion: TIMELINE_VERSION,
          mediaKey,
          pageUrl: '',
          title: '',
          duration: 0,
          sourceLang: 'ja',
          targetLang: 'zh-CN',
          promptVersion: PROMPT_VERSION,
          providerModel,
          cues: [],
          processedChunks: [],
          status: 'partial',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      this.writer.setActiveMediaKey(mediaKey);
    }

    if (intent === 'cached') {
      if (!session.track?.cues.length) {
        trackWriters.release(session.mediaKey, session.sessionId);
        this.session = null;
        return { ok: false, error: '没有可用的缓存字幕' };
      }
      session.state = 'running';
      this.setBadge('ON');
      this.setDetail(session, `缓存播放 · ${session.track.cues.length} 条`);
    } else if (!streamId) {
      trackWriters.release(session.mediaKey, session.sessionId);
      this.session = null;
      return { ok: false, error: '没有可用的标签页音频流' };
    }

    try {
      if (intent === 'live') {
        await this.offscreen.ensure();
        this.offscreen.post({
          type: 'capture.start',
          tabId,
          streamId,
          generation: 0,
          vad: REALTIME_ASR.vad,
          epoch: 1,
        });
        session.captureEpoch = 1;
      }

      await injectContent(tabId);
      await this.send(session, {
        type: 'session.started',
        sessionId,
        settings,
        intent,
      });
      this.setDetail(session, '正在查找视频…');

      if (intent === 'live') {
        session.fallbackTimer = setTimeout(() => {
          if (this.session !== session || session.activeFrameId !== undefined) return;
          session.detail = '未检测到视频元素，字幕显示在页面底部';
          void this.activateFrame(session, 0, 'fallback').then(() => {
            if (this.session === session && session.track) void this.sendTrack(session);
          });
        }, 2500);

        session.noAudioTimer = setTimeout(() => {
          if (this.session !== session || !session.audioActive) return;
          if (session.userPaused || session.autoPaused) return;
          if (Date.now() - session.lastAudibleAt > 8000 && session.audioLevel < 0.002) {
            session.noAudioNotified = true;
            session.detail = '未检测到音频：视频可能静音或没有音轨';
            this.notice(session, 'warn', 'audio.silent', '未检测到音频，请确认视频已取消静音，且该视频有音轨');
          }
        }, 10_000);
      } else {
        session.state = 'running';
      }
      return { ok: true };
    } catch (err) {
      log('error', 'session.start_failed', { tabId, error: String(err) });
      await this.stop(tabId, true);
      return { ok: false, error: String(err instanceof Error ? err.message : err) };
    }
  }


  async handleFrameCommitted(tabId: number, frameId: number, url: string): Promise<void> {
    const session = this.session;
    if (!session || session.tabId !== tabId || frameId === 0) return;
    session.frames.delete(frameId);
    if (session.activeFrameId !== frameId) return;
    const oldFrameId = session.activeFrameId;
    session.activeFrameId = undefined;
    log('warn', 'frame.committed', { tabId, frameId, url });
    await sendToTab(tabId, { type: 'overlay.deactivate' }, oldFrameId).catch(() => undefined);
    const injected = await injectFrameContent(tabId, frameId);
    if (!injected) {
      this.notice(session, 'error', 'frame.inject_failed', '嵌入播放器已变化，且无法重新注入；请重新开始翻译');
      await this.stop(tabId);
      return;
    }
    await sendToTab(session.tabId, {
      type: 'session.started',
      sessionId: session.sessionId,
      settings: session.settings,
      intent: session.intent,
    }, frameId).catch(() => undefined);
    await this.activateFrame(session, frameId, 'iframe-reload');
    if (session.track?.cues.length) void this.sendTrack(session);
  }

  frameGone(tabId?: number, frameId?: number): void {
    const session = this.session;
    if (!session || tabId === undefined || frameId === undefined || tabId !== session.tabId) return;
    session.frames.delete(frameId);
    if (session.activeFrameId === frameId) {
      session.activeFrameId = undefined;
      this.chooseFrame(session);
    }
  }

  async flushTrack(tabId?: number): Promise<void> {
    const session = this.session;
    if (!session || (tabId !== undefined && session.tabId !== tabId)) return;
    await this.writer.flushNow(session.mediaKey);
  }

  async stop(tabId?: number, _silent = false): Promise<void> {
    const session = this.session;
    if (!session) {
      this.offscreen.post({ type: 'capture.stop' });
      return;
    }
    if (tabId !== undefined && session.tabId !== tabId) return;

    // Flush the VAD tail *while the session still exists*: the flushed segment
    // is delivered as audio.segment before the ack, and a null session would
    // drop it.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        session.flushWaiter = undefined;
        resolve();
      }, 500);
      session.flushWaiter = () => {
        clearTimeout(timer);
        session.flushWaiter = undefined;
        resolve();
      };
      this.offscreen.post({ type: 'capture.flush' });
    });
    // Let in-flight recognition/translation land before the session is torn
    // down, but never let a slow provider hold the stop for long.
    await Promise.race([
      session.pipeline.whenIdle(),
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
    const pending = session.pipeline.pendingTasks();
    const persisted: Array<Promise<void>> = [];
    if (pending.length > 0) {
      log('info', 'session.pending_segments', { count: pending.length });
      for (const task of pending) persisted.push(this.persistSegment(session, task));
    }
    for (const cue of session.track?.cues ?? []) {
      if (cue.status !== 'ok' && cue.zh.trim() === '') {
        persisted.push(this.persistTranslation(
          session,
          cue.id,
          cue.src,
          cue.start,
          cue.end,
          cue.status === 'failed' ? 'failed' : 'pending',
        ));
      }
    }
    // Finish the backlog writes (and the gaps they may add) before the final
    // flush, otherwise the eviction windows can be lost with the session.
    await Promise.allSettled(persisted);
    session.pipeline.close();
    await this.writer.flushNow(session.mediaKey);
    this.writer.setActiveMediaKey(undefined);
    trackWriters.release(session.mediaKey, session.sessionId);
    this.session = null;
    if (session.audioTimer) clearTimeout(session.audioTimer);
    if (session.fallbackTimer) clearTimeout(session.fallbackTimer);
    if (session.noAudioTimer) clearTimeout(session.noAudioTimer);
    if (session.autoPauseTimer) clearTimeout(session.autoPauseTimer);
    if (session.capturePauseTimer) clearTimeout(session.capturePauseTimer);
    session.pauseReasons.clear();
    session.service.stop();
    this.offscreen.post({ type: 'capture.stop' });
    await this.send(session, { type: 'session.stopped' }).catch(() => undefined);
    this.setBadge('');
    log('info', 'session.stopped', { tabId: session.tabId });

    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      if (!this.session) void this.offscreen.close();
    }, 4000);
    // Every stop path (popup, tab close, capture ended) must arm the backfill.
    void syncBackfillAlarm();
  }

  applySettings(settings: Settings, secrets: Secrets): void {
    const session = this.session;
    if (!session) return;
    session.settings = settings;
    session.service.updateSettings(settings, secrets);
    void this.send(session, { type: 'settings.updated', settings }).catch(() => undefined);
  }

  view(settings?: Settings, secrets?: Secrets): SessionView {
    const session = this.session;
    if (!session) {
      return { active: false, state: 'idle', providers: settings && secrets ? sessionProviders(settings, secrets) : [] };
    }
    return {
      active: true,
      tabId: session.tabId,
      state: session.state,
      intent: session.intent,
      detail: session.detail,
      stats: { ...session.stats },
      providers: session.service.getProviderStatuses(),
      audioLevel: session.audioLevel,
      startedAt: session.startedAt,
      track: session.track ? summary(session.track) : undefined,
      autoPaused: session.autoPaused,
      buffering: session.autoPaused,
    };
  }

  debugSnapshot() {
    const session = this.session;
    if (!session) return undefined;
    return {
      intent: session.intent,
      state: session.state,
      tabId: session.tabId,
      detail: session.detail,
      audioActive: session.audioActive,
      audioLevel: session.audioLevel,
      asrQueue: session.pipeline.stats().asrQueue,
      asrInFlight: session.pipeline.stats().asrInFlight,
      translateQueue: session.pipeline.stats().translateQueue,
      pipeline: session.pipeline.stats(),
      autoPaused: session.autoPaused,
      userPaused: session.userPaused,
      captureStartVideoTime: session.captureStartVideoTime,
      timeKnown: session.timeKnown,
      untimed: session.untimed,
      captureEpoch: session.captureEpoch,
      capturePaused: session.capturePaused,
      pauseReasons: [...session.pauseReasons],
      generation: session.generation,
      lastSeekFrom: session.lastSeekFrom,
      lastSeekTo: session.lastSeekTo,
      lastAudibleAt: session.lastAudibleAt,
      audioLevelHistory: [...session.audioLevelHistory],
      lastSegmentAt: session.lastSegmentAt,
      captureMode: this.offscreen.lastDebug?.processorMode,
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

  handleContentMessage(message: Record<string, unknown>, sender: chrome.runtime.MessageSender): void {
    const session = this.session;
    const tabId = sender.tab?.id;
    if (!session || tabId !== session.tabId) return;
    const frameId = sender.frameId ?? 0;

    switch (message.type) {
      case 'content.ready': {
        const video = message.video as VideoInfo | undefined;
        if (video) this.updateFrame(session, frameId, video);
        this.chooseFrame(session);
        if (session.track?.cues.length) void this.sendTrack(session);
        break;
      }
      case 'content.video': {
        const video = message.video as VideoInfo | undefined;
        if (video) this.updateFrame(session, frameId, video);
        this.chooseFrame(session);
        break;
      }
      case 'content.time': {
        if (frameId !== session.activeFrameId) break;
        this.handleTime(
          session,
          Number(message.currentTime ?? 0),
          Boolean(message.paused),
          Number(message.rate ?? 1),
        );
        break;
      }
      case 'content.seek': {
        if (frameId !== session.activeFrameId) break;
        if (session.lastSeekAt && Date.now() - session.lastSeekAt < 250) break;
        const time = Number(message.currentTime ?? session.currentTime);
        this.handleSeek(session, time);
        break;
      }
      default:
        break;
    }
  }

  private updateFrame(session: Session, frameId: number, video: VideoInfo): void {
    session.frames.set(frameId, video);
    if (session.track) {
      session.track.duration = video.duration || session.track.duration;
      session.track.pageUrl = session.topPageUrl ?? video.pageUrl ?? session.track.pageUrl;
      session.track.title = video.title ?? session.track.title;
      if (video.ended) {
        // Persist "played to the end" so a later pass can mark the track
        // complete even after this session is gone.
        session.track.endedAt = session.track.endedAt ?? Date.now();
        this.maybeComplete(session);
      }
    }
    // The content script also reports a ZERO placeholder for frames without a
    // <video>; only a real, active-frame video may establish the anchor, and
    // only before the audio clock starts. After that the anchor must come from
    // the segment end (see handleAudioSegment), otherwise a video that appears
    // late would shift the whole session by the elapsed delta.
    if (session.intent === 'live' && canAnchorFromVideo(session.activeFrameId, frameId, video)) {
      session.timeKnown = true;
      if (!session.captureStarted) {
        session.captureStartVideoTime = anchorCaptureTime(
          session.captureStartVideoTime,
          video.currentTime,
          true,
        );
      }
    }
  }

  private chooseFrame(session: Session): void {
    const candidates = [...session.frames.entries()].map(([frameId, video]) => ({
      frameId,
      playing: !video.paused && !video.ended,
      area: video.area,
    }));
    const next = selectFrame(candidates, session.activeFrameId);
    if (next === undefined || next === session.activeFrameId) return;
    void this.activateFrame(session, next, 'choose').then(() => {
      this.setDetail(session, `${session.intent === 'cached' ? '缓存播放' : '音频识别中'} · 已找到视频`);
    });
  }

  private async activateFrame(session: Session, frameId: number, reason: string): Promise<void> {
    if (this.session !== session || session.activeFrameId === frameId) return;
    const epoch = ++session.frameEpoch;
    const run = async () => {
      if (this.session !== session || session.frameEpoch !== epoch) return;
      const old = session.activeFrameId;
      session.activeFrameId = frameId;
      if (old !== undefined) {
        await this.sendFrameWithTimeout(session, old, { type: 'overlay.deactivate' }, 'deactivate')
          .catch(() => undefined);
        log('info', 'overlay.deactivate', { from: old, to: frameId, reason, epoch });
      }
      if (this.session !== session || session.frameEpoch !== epoch) return;
      try {
        await this.sendFrameWithTimeout(
          session,
          frameId,
          { type: 'overlay.activate', settings: session.settings },
          'activate',
        );
        log('info', 'overlay.activate', { frameId, reason, epoch });
      } catch (err) {
        log('warn', 'overlay.activate_failed', { frameId, reason, error: String(err) });
        if (session.activeFrameId === frameId) session.activeFrameId = undefined;
      }
    };
    const task = session.activationQueue.then(run, run);
    session.activationQueue = task.catch(() => undefined);
    await task;
  }

  private async sendFrameWithTimeout(
    session: Session,
    frameId: number,
    message: BackgroundToContent,
    label: string,
  ): Promise<void> {
    await Promise.race([
      sendToTab(session.tabId, message, frameId),
      new Promise<void>((_, reject) => {
        setTimeout(() => reject(new Error(`${label} timeout`)), 700);
      }),
    ]);
  }

  private handleOffscreenEvent(event: OffscreenEvent): void {
    const session = this.session;
    if (!session) return;
    switch (event.type) {
      case 'capture.started':
        session.state = 'running';
        session.captureEpoch = Math.max(session.captureEpoch, event.epoch);
        session.captureStarted = true;
        if (!session.untimed) {
          // Anchor at the clock origin; a reconnect re-sends capture.started,
          // and by then the anchor must not be re-sampled from a late video.
          session.captureStartVideoTime = anchorCaptureTime(
            session.captureStartVideoTime,
            session.currentTime,
            session.timeKnown,
          );
        }
        this.setBadge('ON');
        this.setDetail(session, '音频识别中…');
        break;
      case 'capture.paused':
        break;
      case 'capture.resumed':
        if (event.epoch !== session.captureEpoch) {
          log('warn', 'capture.epoch_mismatch', {
            eventEpoch: event.epoch,
            sessionEpoch: session.captureEpoch,
          });
        }
        break;
      case 'capture.flushed':
        session.flushWaiter?.();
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
        if (event.tabId === session.tabId) this.handleAudioSegment(session, event);
        break;
      default:
        break;
    }
  }

  private handleAudioSegment(
    session: Session,
    event: Extract<OffscreenEvent, { type: 'audio.segment' }>,
  ): void {
    if (!session.audioActive) return;

    if (!shouldAcceptSegment(event.generation, session.generation, event.epoch, session.captureEpoch)) {
      session.stats.staleSegmentCount++;
      log('debug', 'capture.stale_segment', {
        generation: event.generation,
        sessionGeneration: session.generation,
        epoch: event.epoch,
        sessionEpoch: session.captureEpoch,
      });
      return;
    }
    session.lastAudibleAt = Date.now();
    session.lastSegmentAt = Date.now();
    if (!isCaptureAnchored(session.captureStartVideoTime) && session.timeKnown) {
      // The audio clock is already running, so the anchor must come from the
      // segment end (currentTime - t1) rather than from a late video sample.
      const healed = computeSegmentAnchor(session.currentTime, event.t1, true);
      if (isCaptureAnchored(healed)) {
        session.captureStartVideoTime = healed;
        session.untimed = false;
        session.stats.selfHealedCount++;
        log('info', 'capture.self_healed', {
          currentTime: session.currentTime,
          t1: event.t1,
          anchor: healed,
        });
      } else {
        // currentTime < t1 means the video restarted after capture began; its
        // timeline cannot be aligned with this audio clock.
        markUntimed(session, 'no_alignment');
      }
    }
    let anchor = session.captureStartVideoTime;
    let persist = true;
    if (!isCaptureAnchored(anchor)) {
      if (session.untimed || !session.timeKnown) {
        // No timeline at all (popup started on a player the content script
        // cannot see, no <video>, or an unalignable late video): show live
        // subtitles on a 0-based clock and keep them out of the track store.
        markUntimed(session, !session.timeKnown ? 'no_video_time' : 'untimed');
        session.stats.untimedCount++;
        anchor = 0;
        persist = false;
      } else {
        session.stats.unanchoredCount++;
        log('warn', 'capture.unanchored', {
          t0: event.t0,
          t1: event.t1,
          generation: event.generation,
        });
        return;
      }
    }
    const window = computeSegmentWindow(anchor, event.t0, event.t1);
    if (!window) return;
    if (persist && this.cachedCovers(session, window.start, window.end)) return;

    const wav = base64ToArrayBuffer(event.wavBase64);
    session.pipeline.push({
      seq: event.seq,
      wav,
      t0: event.t0,
      t1: event.t1,
      generation: event.generation,
      epoch: event.epoch,
      start: window.start,
      end: window.end,
      persist,
    });
  }

  /**
   * Recognition and translation run in two independent workers: a slow
   * translation never delays the next ASR call.
   */
  private createPipeline(session: Session): LivePipeline {
    return new LivePipeline({
      transcribe: async (task) => {
        const prompt = truncateToApproxTokens(
          session.lastContext.at(-1) ?? '',
          REALTIME_PROMPT_CHARS,
        );
        const result = await session.service.transcribe(task.wav, { language: 'ja', prompt });
        if (this.session !== session || task.generation !== session.generation) return null;
        if (!result) {
          session.state = 'degraded';
          this.setDetail(session, '语音识别不可用，请检查 Groq Key 与网络');
          return null;
        }
        const text = normalizeWhitespace(result.text);
        if (!text || isNoSpeech(text)) return null;
        const deduped = dedupeOverlap(session.lastAsrText, text);
        if (!deduped) return null;
        session.lastAsrText = text;
        session.lastContext = [deduped];
        return deduped;
      },
      onText: (task, text) => this.handleAsrText(session, task, text),
      translate: async (_task, text) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), LIVE_TRANSLATE_TIMEOUT_MS);
        const startedAt = Date.now();
        try {
          const hit = await session.service.translateText(text, [], {
            signal: controller.signal,
            timeoutMs: LIVE_TRANSLATE_TIMEOUT_MS,
          });
          session.stats.lastLatencyMs = Date.now() - startedAt;
          return { zh: hit.zh, status: hit.status === 'failed' ? 'failed' : 'ok' };
        } catch {
          return { zh: '', status: 'failed' as const };
        } finally {
          clearTimeout(timer);
        }
      },
      onTranslated: (task, text, zh, status) =>
        this.handleTranslated(session, task, text, zh, status),
      onSpill: (task) => log('warn', 'pipeline.spill_asr', { seq: task.seq, start: task.start }),
      onTranslateSpill: (task, text) =>
        {
          log('warn', 'pipeline.spill_translate', { seq: task.seq, chars: text.length });
        void this.persistTranslation(session, cueIdFor(session.mediaKey, task.start, task.end), text, task.start, task.end);
        },
      onAsrFailure: (task) => void this.persistSegment(session, task),
      onTranslateFailure: (task, text) =>
        void this.persistTranslation(session, cueIdFor(session.mediaKey, task.start, task.end), text, task.start, task.end),
    });
  }

  private handleAsrText(session: Session, task: PipelineTask, text: string): void {
    if (this.session !== session) return;
    session.stats.asrSegments++;
    if (session.track && task.persist) {
      const cue: TrackCue = {
        id: cueIdFor(session.mediaKey, task.start, task.end),
        start: task.start,
        end: task.end,
        src: text,
        zh: '',
        status: 'pending',
      };
      this.writer.appendCue(session.track, cue);
    }
    // No source-only live line: the live overlay only shows Chinese.
  }

  private handleTranslated(
    session: Session,
    task: PipelineTask,
    text: string,
    zh: string,
    status: 'ok' | 'failed',
  ): void {
    if (this.session !== session || task.generation !== session.generation) return;
    const id = cueIdFor(session.mediaKey, task.start, task.end);
    if (session.track && task.persist) {
      this.writer.patchCue(session.track, id, { zh, status });
    }
    session.stats.translatedCues++;
    session.state = status === 'failed' ? 'degraded' : 'running';
    if (status === 'failed') {
      void this.persistTranslation(session, id, text, task.start, task.end);
    } else {
      this.maybeComplete(session);
    }
    // Source-only lines are not wanted; a failed translation stays in the cue
    // (for the backfill to retry) but is not pushed to the overlay.
    if (status === 'ok' && zh.trim() !== '') {
      this.upsertLive(session, { id, source: text, zh, t0: task.t0, t1: task.t1, status });
      this.sendLive(session);
    }
  }

  /** Stores a segment for the background recognizer (only when a track exists). */
  private async persistSegment(session: Session, task: PipelineTask): Promise<void> {
    if (!session.mediaKey || !session.track || !task.persist) return;
    try {
      const { evicted } = await saveSegment({
      id: `${task.start.toFixed(2)}-${task.end.toFixed(2)}`,
      mediaKey: session.mediaKey,
      timelineVersion: TIMELINE_VERSION,
      start: task.start,
      end: task.end,
      t0: task.t0,
      t1: task.t1,
      wav: task.wav,
      attempts: 0,
      createdAt: Date.now(),
      });
      if (!session.track || evicted.length === 0 || this.session !== session) return;
      // The budget evicted older audio: record the lost windows so a later pass
      // can explain/fill them.
      for (const row of evicted) {
        if (row.mediaKey !== session.mediaKey) continue;
        session.track.gaps = [...(session.track.gaps ?? []), { start: row.start, end: row.end }];
      }
      this.writer.markDirty(session.track);
    } catch {
      // best effort
    }
  }

  /** Queues one cue for background re-translation. */
  private async persistTranslation(
    session: Session,
    cueId: string,
    text: string,
    start: number,
    end: number,
    state: 'pending' | 'failed' = 'pending',
  ): Promise<void> {
    if (!session.mediaKey || !session.track) return;
    try {
      await saveTranslation({
        cueId,
        mediaKey: session.mediaKey,
        text,
        start,
        end,
        state,
        attempts: 0,
        nextAttemptAt: 0,
        createdAt: Date.now(),
      });
    } catch {
      // best effort
    }
  }

  private maybeComplete(session: Session): void {
    const track = session.track;
    if (!track || !track.endedAt || track.status === 'complete' || track.cues.length === 0) return;
    track.status = 'complete';
    this.writer.markDirty(track);
    void this.writer.flushNow(session.mediaKey);
  }

  private upsertLive(session: Session, line: LiveLine): void {
    const index = session.liveLines.findIndex((item) => item.id === line.id);
    if (index >= 0) session.liveLines[index] = line;
    else session.liveLines.push(line);
    if (session.liveLines.length > 2) session.liveLines = session.liveLines.slice(-2);
  }

  private sendLive(session: Session): void {
    void this.send(session, { type: 'subtitles.live', lines: session.liveLines }).catch(() => undefined);
  }

  private async sendTrack(session: Session): Promise<void> {
    if (!session.track?.cues.length || session.activeFrameId === undefined) return;
    await sendToTab(
      session.tabId,
      { type: 'subtitles.track', cues: session.track.cues },
      session.activeFrameId,
    ).catch(() => undefined);
  }

  private cachedCovers(session: Session, start: number, end: number): boolean {
    if (!session.track || end <= start) return false;
    return session.track.cues.some((cue) => {
      if (cue.status !== 'ok' || cue.zh.trim() === '') return false;
      const overlap = Math.min(end, cue.end) - Math.max(start, cue.start);
      return overlap >= (end - start) * 0.6;
    });
  }

  private handleTime(session: Session, currentTime: number, paused: boolean, rate: number): void {
    let didSeek = false;
    if (Number.isFinite(currentTime) && currentTime >= 0) {
      session.timeKnown = true;
      const sinceSeek = session.lastSeekAt ? Date.now() - session.lastSeekAt : Number.POSITIVE_INFINITY;
      if (session.lastTime > 0 && Math.abs(currentTime - session.lastTime) > 3 && sinceSeek > 500) {
        this.handleSeek(session, currentTime);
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
      session.autoPaused = false;
      session.pauseReasons.delete('auto');
      session.captureStartVideoTime = currentTime;
      session.timeKnown = true;
      session.lastSeekTo = currentTime;
      session.lagSince = 0;
    }
    this.reconcileCapture(session);
    if (rate > 1.6 && session.audioActive) this.setDetail(session, `当前 ${rate.toFixed(1)}x 倍速，语音识别质量可能下降`);
    this.maybeAutoPause(session);
  }

  private handleSeek(session: Session, newTime?: number): void {
    if (newTime !== undefined && isNoopSeek(session.currentTime, newTime)) {
      log('debug', 'seek.noop', { from: session.currentTime, to: newTime, generation: session.generation });
      return;
    }
    if (session.autoPauseTimer) clearTimeout(session.autoPauseTimer);
    session.autoPauseTimer = undefined;
    session.autoPaused = false;
    session.pauseReasons.delete('auto');
    session.pauseReasons.delete('seek');
    const from = session.currentTime;
    session.lastSeekFrom = from;
    session.lastSeekAt = Date.now();
    if (newTime !== undefined) {
      session.lastSeekTo = newTime;
      session.currentTime = newTime;
      session.lastTime = newTime;
      session.captureStartVideoTime = newTime;
      session.timeKnown = true;
      // The seek re-anchors against a freshly reset VAD clock, so the session
      // has a real timeline again.
      session.untimed = false;
    }
    session.generation++;
    session.pipeline.abortGeneration(session.generation);
    this.offscreen.post({ type: 'capture.generation', generation: session.generation });
    void this.send(session, { type: 'subtitles.clear' }).catch(() => undefined);
    void this.sendTrack(session);
    log('warn', 'seek', { from, to: newTime, generation: session.generation });
  }

  private reconcileCapture(session: Session): void {
    if (session.intent !== 'live') return;
    const shouldPause = session.pauseReasons.size > 0;
    if (shouldPause) {
      if (session.capturePaused || session.capturePauseTimer) return;
      // A seek often flips paused=true for a few milliseconds. Debounce the
      // pause so capture is not flushed and restarted on every scrub.
      session.capturePauseTimer = setTimeout(() => {
        session.capturePauseTimer = undefined;
        if (this.session !== session || session.pauseReasons.size === 0) return;
        if (session.capturePaused) return;
        session.capturePaused = true;
        this.offscreen.post({ type: 'capture.pause' });
        log('info', 'capture.pause', {
          reasons: [...session.pauseReasons],
          at: session.currentTime,
        });
      }, 180);
      return;
    }
    if (session.capturePauseTimer) {
      clearTimeout(session.capturePauseTimer);
      session.capturePauseTimer = undefined;
    }
    if (!session.capturePaused) return;
    this.beginResume(session);
  }

  private beginResume(session: Session): void {
    if (session.pauseReasons.size > 0) return;
    const oldAnchor = session.captureStartVideoTime;
    const next = computeBeginResume(session.captureEpoch, session.timeKnown, session.currentTime);
    session.captureEpoch = next.epoch;
    session.captureStartVideoTime = next.anchor;
    if (isCaptureAnchored(next.anchor)) session.untimed = false;
    session.capturePaused = false;
    this.offscreen.post({ type: 'capture.resume', epoch: next.epoch });
    log('info', 'capture.resume', {
      oldAnchor,
      newAnchor: next.anchor,
      generation: session.generation,
      epoch: next.epoch,
      capturePaused: false,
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
    const asr = session.pipeline.stats();
    if (asr.asrQueue === 0 && asr.asrInFlight === 0) {
      session.lagSince = 0;
      return;
    }
    if (!isCaptureAnchored(session.captureStartVideoTime)) {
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
    if (session.pauseReasons.size > 0) {
      this.reconcileCapture(session);
      return;
    }
    if (session.capturePaused) this.beginResume(session);
    else this.reconcileCapture(session);
    void sendToTab(
      session.tabId,
      { type: 'playback.control', action: 'resume', reason: 'subtitles' },
      session.activeFrameId,
    ).catch(() => undefined);
    this.setDetail(session, '继续播放，字幕可能落后');
  }

  private async send(session: Session, message: BackgroundToContent): Promise<unknown> {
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
      return await sendToTab(session.tabId, message, frameId);
    } catch (err) {
      log('debug', 'tab.send_failed', { type: message.type, error: String(err) });
      return undefined;
    }
  }

  private notice(session: Session, level: 'info' | 'warn' | 'error', code: string, message: string): void {
    log(level, code, { message });
    void this.send(session, { type: 'notice', notice: { level, code, message } }).catch(() => undefined);
  }

  private setDetail(session: Session, detail: string): void {
    session.detail = detail;
  }

  private setBadge(text: string): void {
    void chrome.action.setBadgeText({ text }).catch(() => undefined);
    if (text) void chrome.action.setBadgeBackgroundColor({ color: text === 'ON' ? '#16a34a' : '#dc2626' }).catch(() => undefined);
  }
}

function sessionProviders(settings: Settings, secrets: Secrets) {
  // Lightweight status projection without starting a session.
  try {
    const fake = new TranslationService(settings, secrets, 'debug');
    return fake.getProviderStatuses();
  } catch {
    return [];
  }
}

/**
 * Switches the session to a live-only timeline: no anchor, no track writes.
 * Logged once so the diagnosis page can separate "untimed but working" from
 * "no audio segments at all".
 */
function markUntimed(session: Session, reason: string): void {
  if (session.untimed) return;
  session.untimed = true;
  log('warn', 'capture.untimed', { reason, at: session.currentTime });
}

/**
 * Stable cue id: the same video seconds always map to the same cue across
 * sessions, so a re-capture can never silently overwrite a translated cue with
 * a different time window.
 */
function cueIdFor(mediaKey: string | undefined, start: number, end: number): string {
  const key = (mediaKey ?? 'untimed').slice(-10);
  return `${key}:${start.toFixed(2)}-${end.toFixed(2)}`;
}
