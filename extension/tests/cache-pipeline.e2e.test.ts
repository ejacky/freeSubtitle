import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OffscreenManager } from '../src/background/offscreen-manager';
import { SessionManager } from '../src/background/session-manager';
import { runBackfillTick } from '../src/background/backfill';
import { CAPTURE_UNANCHORED } from '../src/lib/capture-clock';
import type { OffscreenEvent } from '../src/lib/messaging/protocol';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import { backlogCounts, clearBacklog, resetDbForTests, setIdbFactory } from '../src/lib/backlog-store';
import { getTrack, resetDbForTests as resetTracks, setIdbFactory as setTrackIdb } from '../src/lib/track-store';
import type { VideoInfo } from '../src/types';

let translateMode: 'fail' | 'ok' = 'fail';

vi.mock('../src/background/inject', () => ({
  injectContent: vi.fn(async () => undefined),
  injectFrameContent: vi.fn(async () => true),
}));

vi.mock('../src/lib/translate/service', () => ({
  TranslationService: class {
    async transcribe() {
      return { text: 'テスト', language: 'ja', provider: 'mock' };
    }

    async translateText() {
      return translateMode === 'ok'
        ? { zh: '测试', provider: 'mock', status: 'ok' as const }
        : { zh: '', provider: 'mock', status: 'failed' as const };
    }

    hasUsableTranslation() {
      return true;
    }

    getProviderStatuses() {
      return [{ id: 'mock', label: 'Mock', ok: true }];
    }

    updateSettings() {
      // no-op
    }

    stop() {
      // no-op
    }
  },
}));

const STREAM_ID = 'stream-e2e';
const MEDIA_KEY = 'e2e-media-key';

const VIDEO: VideoInfo = {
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
    if (message.type === 'capture.flush') {
      queueMicrotask(() => this.emit({ type: 'capture.flushed', tabId: 1, epoch: 0, lastSeq: 0 }));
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
}

function installChrome(): void {
  vi.stubGlobal('chrome', {
    tabs: {
      get: async () => ({ url: 'https://example.test/watch' }),
      sendMessage: async () => undefined,
    },
    action: {
      setBadgeText: async () => undefined,
      setBadgeBackgroundColor: async () => undefined,
    },
    storage: { local: { get: async () => ({}) }, session: { get: async () => ({}) } },
  });
}

async function flushMicro(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('cache pipeline end to end', () => {
  let offscreen: FakeOffscreen;
  let manager: SessionManager | null = null;

  beforeEach(async () => {
    setTrackIdb(globalThis.indexedDB);
    await resetTracks();
    setIdbFactory(globalThis.indexedDB);
    await resetDbForTests();
    await clearBacklog();
    installChrome();
    translateMode = 'fail';
    offscreen = new FakeOffscreen();
  });

  it('keeps the cue time, recovers the translation in the backfill, and serves it from cache', async () => {
    manager = new SessionManager(offscreen as unknown as OffscreenManager);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.privacy.consentAccepted = true;
    const started = await manager.start(1, STREAM_ID, 'live', settings, {}, MEDIA_KEY);
    expect(started.ok).toBe(true);
    await flushMicro();

    manager.handleContentMessage({ type: 'content.ready', video: VIDEO }, SENDER);
    await flushMicro();
    manager.handleContentMessage({ type: 'content.video', video: VIDEO }, SENDER);
    await flushMicro();
    offscreen.emit({ type: 'capture.started', tabId: 1, epoch: 1 });
    await flushMicro();
    expect(manager.debugSnapshot()?.captureStartVideoTime).toBe(12.5);

    // A segment is recognized but the translation fails: the cue is persisted as
    // pending and a translation job is queued.
    offscreen.emit({
      type: 'audio.segment',
      tabId: 1,
      seq: 1,
      wavBase64: '',
      t0: 0,
      t1: 0.5,
      rms: 0.1,
      generation: 0,
      epoch: 1,
    });
    await flushMicro();
    expect((await backlogCounts()).translations).toBe(1);

    await manager.stop();
    manager = null;
    await flushMicro();

    let track = await getTrack(MEDIA_KEY);
    expect(track).not.toBeNull();
    const before = track!.cues[0]!;
    expect(before.start).toBeCloseTo(12.5, 2);
    expect(before.end).toBeCloseTo(13, 2);
    expect(before.zh).toBe('');
    expect(track!.cues.length).toBe(1);

    // Background pass: the provider works now, the cue gets its Chinese.
    translateMode = 'ok';
    const result = await runBackfillTick(5_000);
    expect(result.translated).toBe(1);
    expect(await backlogCounts()).toEqual({ segments: 0, translations: 0 });

    track = await getTrack(MEDIA_KEY);
    const after = track!.cues[0]!;
    // Same timeline, now translated: this is what the second (cached) pass reads.
    expect(after.start).toBeCloseTo(before.start, 5);
    expect(after.end).toBeCloseTo(before.end, 5);
    expect(after.zh).toBe('测试');
    expect(after.status).toBe('ok');
    expect((await backlogCounts()).segments + (await backlogCounts()).translations).toBe(0);
    // Cached routing condition used by the popup: found && cues > 0.
    expect(track!.cues.length).toBeGreaterThan(0);
    expect(CAPTURE_UNANCHORED).toBe(-1);
  });
});
