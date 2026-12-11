import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runBackfillTick } from '../src/background/backfill';
import {
  clearBacklog,
  getTranslation,
  resetDbForTests,
  saveTranslation,
  setIdbFactory,
} from '../src/lib/backlog-store';
import { saveTrack } from '../src/lib/track-store';
import { REALTIME_ASR_PROFILE } from '../src/lib/asr/realtime';
import { PROMPT_VERSION } from '../src/lib/translate/prompt';
import { TIMELINE_VERSION } from '../src/lib/capture-session';
import type { TrackRecord } from '../src/types';

vi.mock('../src/lib/translate/service', () => ({
  TranslationService: class {
    async translateText() {
      return { zh: '', status: 'failed' as const };
    }
    hasUsableTranslation() {
      return true;
    }
    async transcribe() {
      return null;
    }
    updateSettings() {}
    stop() {}
    getProviderStatuses() {
      return [];
    }
  },
}));

function installChrome(): void {
  vi.stubGlobal('chrome', {
    storage: { local: { get: async () => ({}) } },
    alarms: { get: async () => undefined, create: async () => undefined, clear: async () => undefined },
  });
}

const MEDIA_KEY = 'm-retry';
const CUE_ID = 'm-retry:3.27-5.97';

function track(): TrackRecord {
  return {
    mediaKey: MEDIA_KEY,
    version: 2,
    timelineVersion: TIMELINE_VERSION,
    promptVersion: PROMPT_VERSION,
    asrProfile: REALTIME_ASR_PROFILE,
    sourceLang: 'ja',
    targetLang: 'zh-CN',
    cues: [
      {
        id: CUE_ID,
        start: 3.266824,
        end: 5.966824,
        src: '逮捕されたのは新宿区立',
        zh: '',
        status: 'failed',
      },
    ],
    processedChunks: [],
    pageUrl: 'https://example.test/watch',
    title: 'test',
    duration: 600,
    status: 'partial',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe('backfill retry retention', () => {
  beforeEach(async () => {
    setIdbFactory(globalThis.indexedDB);
    await resetDbForTests();
    await clearBacklog();
    installChrome();
    await saveTrack(track());
  });

  it('keeps a failing job past the old 3-attempt deletion point', async () => {
    await saveTranslation({
      cueId: CUE_ID,
      mediaKey: MEDIA_KEY,
      text: '逮捕されたのは新宿区立',
      start: 3.266824,
      end: 5.966824,
      state: 'failed',
      attempts: 3,
      nextAttemptAt: 0,
      createdAt: Date.now(),
    });

    await runBackfillTick(5_000);

    const job = await getTranslation(MEDIA_KEY, CUE_ID);
    expect(job).not.toBeNull();
    expect(job!.attempts).toBeGreaterThanOrEqual(4);
    expect(job!.nextAttemptAt).toBeGreaterThan(Date.now());
  });
});
