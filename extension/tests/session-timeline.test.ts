import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OffscreenManager } from '../src/background/offscreen-manager';
import { SessionManager } from '../src/background/session-manager';
import { CAPTURE_UNANCHORED } from '../src/lib/capture-clock';
import type { OffscreenEvent } from '../src/lib/messaging/protocol';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import type { VideoInfo } from '../src/types';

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

  it('keeps live subtitles for a session without a timeline (no mediaKey)', async () => {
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
