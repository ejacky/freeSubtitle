import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubtitleOverlay } from '../src/content/overlay';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import type { LiveLine } from '../src/types';

/**
 * These cases exercise the placeholder state machine only. They deliberately
 * avoid attach()/render(): the logic under test (timers + pause gating) does
 * not need a DOM, so no jsdom dependency is introduced.
 */
interface OverlayInternals {
  placeholder: string | null;
  video: { paused: boolean; ended: boolean } | null;
}

const internals = (overlay: SubtitleOverlay): OverlayInternals =>
  overlay as unknown as OverlayInternals;

function liveLine(id: string): LiveLine {
  return { id, source: 'テスト', zh: '', t0: 0, t1: 1, status: 'pending' };
}

describe('overlay placeholders', () => {
  let overlay: SubtitleOverlay;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    overlay = new SubtitleOverlay(structuredClone(DEFAULT_SETTINGS));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the paused hint when live lines arrive while paused', () => {
    internals(overlay).video = { paused: true, ended: false };
    overlay.showPausedPlaceholder('已暂停，继续播放后生成字幕');
    overlay.setLive([liveLine('l1')]);
    expect(internals(overlay).placeholder).toBe('已暂停，继续播放后生成字幕');
  });

  it('clears the hint when live lines arrive during playback', () => {
    internals(overlay).video = { paused: false, ended: false };
    overlay.showPausedPlaceholder('已暂停，继续播放后生成字幕');
    overlay.setLive([liveLine('l1')]);
    expect(internals(overlay).placeholder).toBeNull();
  });

  it('swaps to the fallback text, then hides it', () => {
    overlay.showPlaceholder('正在生成字幕…', '当前位置没有检测到语音', 30_000);
    expect(internals(overlay).placeholder).toBe('正在生成字幕…');

    vi.advanceTimersByTime(30_000);
    expect(internals(overlay).placeholder).toBe('当前位置没有检测到语音');

    vi.advanceTimersByTime(10_000);
    expect(internals(overlay).placeholder).toBeNull();
  });

  it('never lets an old hide timer clear a newer paused hint', () => {
    overlay.showPlaceholder('正在生成字幕…', '当前位置没有检测到语音', 30_000);
    vi.advanceTimersByTime(30_000); // hide timer armed
    overlay.showPausedPlaceholder('已暂停，继续播放后生成字幕');

    vi.advanceTimersByTime(10_000);
    expect(internals(overlay).placeholder).toBe('已暂停，继续播放后生成字幕');
  });
});
