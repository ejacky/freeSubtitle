import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OffscreenManager } from '../src/background/offscreen-manager';
import { SessionManager } from '../src/background/session-manager';
import { CAPTURE_UNANCHORED } from '../src/lib/capture-clock';
import type { OffscreenEvent } from '../src/lib/messaging/protocol';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import { getTrack, saveTrack } from '../src/lib/track-store';
import type { TrackRecord, VideoInfo } from '../src/types';

vi.mock('../src/background/inject', () => ({
  injectContent: vi.fn(async () => undefined),
  injectFrameContent: vi.fn(async () => true),
}));

// Keep IndexedDB out of these wiring tests: they assert anchor/epoch plumbing,
// not persistence.
vi.mock('../src/lib/track-store', () => ({
  getTrack: vi.fn(async () => null),
  summary: vi.fn(() => ({ found: false })),
  saveTrack: vi.fn(async () => undefined),
  pruneTracks: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/translate/service', () => ({
  TranslationService: class {
    async transcribe() {
      return { text: 'テスト', language: 'ja', provider: 'mock' };
    }

    async translateText() {
      return { zh: '测试', provider: 'mock', status: 'ok' };
    }

    getProviderStatuses() {
      return [];
    }

    updateSettings() {
      // no-op
    }

    stop() {
      // no-op
    }
  },
}));

/** The ZERO placeholder the content script sends when a frame has no <video>. */
const ZERO: VideoInfo = {
  area: 0,
  width: 0,
  height: 0,
  paused: true,
  currentTime: 0,
  duration: 0,
  drm: false,
};

const REAL: VideoInfo = {
  area: 640 * 360,
  width: 640,
  height: 360,
  paused: false,
  currentTime: 12.5,
  duration: 600,
  drm: false,
};

const SENDER = { tab: { id: 1 }, frameId: 0 } as unknown as chrome.runtime.MessageSender;

class FakeOffscreen {
  readonly posted: Array<Record<string, unknown>> = [];
  lastDebug: undefined;
  private readonly listeners = new Set<(event: OffscreenEvent) => void>();

  onEvent(listener: (event: OffscreenEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async ensure(): Promise<chrome.runtime.Port> {
    return {} as chrome.runtime.Port;
  }

  post(message: Record<string, unknown>): void {
    this.posted.push(message);
    // Mimic the offscreen document: every flush is acknowledged after the
    // (synchronously emitted) tail segment.
    if (message.type === 'capture.flush') {
      queueMicrotask(() => {
        this.emit({ type: 'capture.flushed', tabId: Number(message.tabId ?? 1), epoch: 0, lastSeq: 0 });
      });
    }
  }

  requestDebug(): void {
    // no-op
  }

  async close(): Promise<void> {
    // no-op
  }

  emit(event: OffscreenEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  types(): string[] {
    return this.posted.map((message) => String(message.type));
  }

  clear(): void {
    this.posted.length = 0;
  }

  last(type: string): Record<string, unknown> | undefined {
    return [...this.posted].reverse().find((message) => message.type === type);
  }
}

function installChromeStub(): void {
  vi.stubGlobal('chrome', {
    tabs: {
      get: async () => ({ url: 'https://example.test/watch' }),
      sendMessage: async () => undefined,
    },
    action: {
      setBadgeText: async () => undefined,
      setBadgeBackgroundColor: async () => undefined,
    },
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function startLive(offscreen: FakeOffscreen, mediaKey = 'm1'): Promise<SessionManager> {
  const manager = new SessionManager(offscreen as unknown as OffscreenManager);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.privacy.consentAccepted = true;
  const result = await manager.start(1, 'stream-1', 'live', settings, {}, mediaKey);
  expect(result.ok).toBe(true);
  await flush();
  return manager;
}

/**
 * Mirrors the real sequence: the first content.ready arrives before the frame
 * is activated, then the content script announces again once it holds the
 * overlay, which is when the anchor is established.
 */
async function activateWithRealVideo(manager: SessionManager): Promise<void> {
  manager.handleContentMessage({ type: 'content.ready', video: REAL }, SENDER);
  await flush();
  manager.handleContentMessage({ type: 'content.video', video: REAL }, SENDER);
  await flush();
}

describe('session timeline wiring', () => {
  let offscreen: FakeOffscreen;
  let manager: SessionManager | null = null;

  beforeEach(async () => {
    // Only timer APIs; leave Date/setImmediate real so async plumbing settles.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    installChromeStub();
    vi.mocked(getTrack).mockResolvedValue(null);
    offscreen = new FakeOffscreen();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager?.stop().catch(() => undefined);
    manager = null;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('does not anchor the ZERO placeholder sent for a frame without a video', async () => {
    manager = await startLive(offscreen);
    manager.handleContentMessage({ type: 'content.ready', video: ZERO }, SENDER);
    await flush();

    offscreen.emit({ type: 'capture.started', tabId: 1, epoch: 1 });
    const snap = manager.debugSnapshot()!;
    expect(snap.captureStartVideoTime).toBe(CAPTURE_UNANCHORED);
    expect(snap.timeKnown).toBe(false);
  });

  it('anchors on the first real video of the active frame', async () => {
    manager = await startLive(offscreen);
    manager.handleContentMessage({ type: 'content.ready', video: ZERO }, SENDER);
    await flush();
    manager.handleContentMessage({ type: 'content.video', video: REAL }, SENDER);
    await flush();

    const snap = manager.debugSnapshot()!;
    expect(snap.captureStartVideoTime).toBe(12.5);
    expect(snap.timeKnown).toBe(true);
  });

  it('does not anchor a ZERO placeholder even from the active frame', async () => {
    manager = await startLive(offscreen);
    manager.handleContentMessage({ type: 'content.ready', video: ZERO }, SENDER);
    await flush();
    // The frame is active now; a second ZERO arrives from it (activateFrame ->
    // announce), which is exactly the regression path.
    manager.handleContentMessage({ type: 'content.video', video: ZERO }, SENDER);
    await flush();

    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(CAPTURE_UNANCHORED);
    expect(manager.debugSnapshot()?.timeKnown).toBe(false);
  });

  it('ignores a ZERO placeholder after a real video anchored the clock', async () => {
    manager = await startLive(offscreen);
    await activateWithRealVideo(manager);
    manager.handleContentMessage({ type: 'content.video', video: ZERO }, SENDER);
    await flush();

    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(12.5);
  });

  it('accepts segments without a timeline but keeps them out of the track store', async () => {
    // Popup found a video (mediaKey set) but the content script never reports a
    // <video>: no content.time at all, so no anchor and no timeKnown.
    manager = await startLive(offscreen);
    vi.mocked(saveTrack).mockClear();
    offscreen.emit({ type: 'capture.started', tabId: 1, epoch: 1 });
    await flush();
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 0,
      t1: 1,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    // Let ASR/translation finish so any cue would have been appended and the
    // writer's debounce timer scheduled.
    await flush();
    const stats = manager.debugSnapshot()!.stats;
    // Positive assertion: the segment really ran through ASR, it was not
    // silently dropped (that would also leave the counters at 0).
    expect(stats.asrSegments).toBe(1);
    expect(stats.translatedCues).toBe(1);
    expect(stats.unanchoredCount).toBe(0);
    expect(stats.staleSegmentCount).toBe(0);
    expect(stats.untimedCount).toBe(1);
    expect(manager.debugSnapshot()?.untimed).toBe(true);
    // Past the track writer's 800 ms debounce: the cue has no real video time,
    // so nothing may be persisted.
    vi.advanceTimersByTime(1000);
    await flush();
    expect(vi.mocked(saveTrack)).not.toHaveBeenCalled();
  });

  it('persists the cue once a real video timeline is known', async () => {
    manager = await startLive(offscreen);
    await activateWithRealVideo(manager);
    vi.mocked(saveTrack).mockClear();
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 0,
      t1: 1,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    const calls = vi.mocked(saveTrack).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const record = calls.at(-1)![0] as TrackRecord;
    const cue = record.cues.find((entry) => entry.src === 'テスト');
    expect(cue).toBeDefined();
    expect(cue!.start).toBeCloseTo(12.5, 5);
    expect(cue!.end).toBeCloseTo(13.5, 5);
    expect(cue!.zh).toBe('测试');
    expect(cue!.status).toBe('ok');
  });

  it('self-heals instead of anchoring on a late video sample after running untimed', async () => {
    manager = await startLive(offscreen);
    // The audio clock is already running when the video finally shows up.
    offscreen.emit({ type: 'capture.started', tabId: 1, epoch: 1 });
    await flush();
    // A segment ran on a 0-based clock before any video time was reported.
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 0,
      t1: 1,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    await flush();
    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(CAPTURE_UNANCHORED);

    // The video shows up much later (e.g. a player the content script did not
    // see at first). Anchoring from its currentTime here would shift the whole
    // tail by the elapsed delta.
    const late: VideoInfo = { ...REAL, currentTime: 300 };
    manager.handleContentMessage({ type: 'content.ready', video: late }, SENDER);
    await flush();
    manager.handleContentMessage({ type: 'content.video', video: late }, SENDER);
    await flush();
    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(CAPTURE_UNANCHORED);

    manager.handleContentMessage({ type: 'content.time', currentTime: 301, paused: false, rate: 1 }, SENDER);
    await flush();
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 2,
      wavBase64: '',
      t0: 1,
      t1: 2,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    await flush();
    // Self-heal: anchor = currentTime - t1 = 301 - 2.
    expect(manager.debugSnapshot()?.captureStartVideoTime).toBeCloseTo(299, 5);
  });

  it('downgrades to live-only when the video restarts after capture began', async () => {
    manager = await startLive(offscreen);
    offscreen.emit({ type: 'capture.started', tabId: 1, epoch: 1 });
    await flush();

    const restarted: VideoInfo = { ...REAL, currentTime: 0.5 };
    manager.handleContentMessage({ type: 'content.ready', video: restarted }, SENDER);
    await flush();
    manager.handleContentMessage({ type: 'content.video', video: restarted }, SENDER);
    await flush();
    manager.handleContentMessage({ type: 'content.time', currentTime: 0.5, paused: false, rate: 1 }, SENDER);
    await flush();
    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(CAPTURE_UNANCHORED);

    vi.mocked(saveTrack).mockClear();
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 20.3,
      t1: 21.3,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();

    const snap = manager.debugSnapshot()!;
    // currentTime - t1 < 0 means no alignment is possible; do not clamp to 0.
    expect(snap.captureStartVideoTime).toBe(CAPTURE_UNANCHORED);
    expect(snap.untimed).toBe(true);
    expect(snap.stats.untimedCount).toBe(1);
    expect(snap.stats.asrSegments).toBe(1);
    expect(vi.mocked(saveTrack)).not.toHaveBeenCalled();
  });

  it('does not let the cache skip an untimed segment', async () => {
    const record = {
      version: 2,
      asrProfile: 'test',
      timelineVersion: 2,
      mediaKey: 'm1',
      pageUrl: 'https://example.test/watch',
      title: 't',
      duration: 600,
      sourceLang: 'ja',
      targetLang: 'zh-CN',
      promptVersion: 1,
      cues: [{ id: 'c1', start: 0, end: 1, src: '前', zh: '前', status: 'ok' }],
      processedChunks: [],
      status: 'partial',
      createdAt: 0,
      updatedAt: 0,
    } as unknown as TrackRecord;
    vi.mocked(getTrack).mockResolvedValueOnce(record);

    manager = await startLive(offscreen);
    offscreen.emit({ type: 'capture.started', tabId: 1, epoch: 1 });
    await flush();
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 0,
      t1: 1,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    await flush();

    const snap = manager.debugSnapshot()!;
    expect(snap.untimed).toBe(true);
    // The cached cue covers 0–1 s exactly, but persist=false must bypass the
    // "already covered" shortcut, otherwise this segment would be dropped.
    expect(snap.stats.asrSegments).toBe(1);
  });

  it('re-anchors and bumps the epoch when capture resumes after a pause', async () => {
    manager = await startLive(offscreen);
    await activateWithRealVideo(manager);
    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(12.5);

    manager.handleContentMessage({ type: 'content.time', currentTime: 30, paused: true, rate: 1 }, SENDER);
    vi.advanceTimersByTime(180);
    expect(offscreen.types()).toContain('capture.pause');
    expect(manager.debugSnapshot()?.capturePaused).toBe(true);

    manager.handleContentMessage({ type: 'content.time', currentTime: 30, paused: false, rate: 1 }, SENDER);
    await flush();

    const resume = offscreen.last('capture.resume');
    expect(resume?.epoch).toBe(2);
    const snap = manager.debugSnapshot()!;
    expect(snap.captureStartVideoTime).toBe(30);
    expect(snap.captureEpoch).toBe(2);
    expect(snap.capturePaused).toBe(false);
  });

  it('flushes capture and waits for the ack before tearing the session down', async () => {
    manager = await startLive(offscreen);
    offscreen.emit({ type: 'capture.started', tabId: 1, epoch: 1 });
    await flush();
    offscreen.clear();

    const stopping = manager.stop();
    await flush();
    expect(offscreen.types()).toContain('capture.flush');
    expect(offscreen.types()).not.toContain('capture.stop');

    offscreen.emit({ type: 'capture.flushed', tabId: 1, epoch: 1, lastSeq: 0 });
    await flush();
    await stopping;
    expect(offscreen.types()).toContain('capture.stop');
  });

  it('drops segments from an older epoch after a resume', async () => {
    manager = await startLive(offscreen);
    await activateWithRealVideo(manager);
    manager.handleContentMessage({ type: 'content.time', currentTime: 30, paused: true, rate: 1 }, SENDER);
    vi.advanceTimersByTime(180);
    manager.handleContentMessage({ type: 'content.time', currentTime: 30, paused: false, rate: 1 }, SENDER);
    await flush();

    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 0,
      t1: 1,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    expect(manager.debugSnapshot()?.stats.staleSegmentCount).toBe(1);
  });

  it('self-heals the anchor for a live session started without a mediaKey', async () => {
    manager = await startLive(offscreen, undefined);
    manager.handleContentMessage({ type: 'content.ready', video: ZERO }, SENDER);
    await flush();
    manager.handleContentMessage({ type: 'content.time', currentTime: 0, paused: false, rate: 1 }, SENDER);
    await flush();

    // Unanchored, but with no track the segment must still be accepted with a
    // 0-based clock instead of being dropped as "unanchored".
    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(CAPTURE_UNANCHORED);
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 0,
      t1: 1,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    const stats = manager.debugSnapshot()!.stats;
    expect(stats.unanchoredCount).toBe(0);
    expect(stats.staleSegmentCount).toBe(0);
  });
});
