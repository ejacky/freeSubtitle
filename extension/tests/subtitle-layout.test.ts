import { describe, expect, it } from 'vitest';
import { bottomSafeOffset, clampOverlayBottom, shouldShowSource } from '../src/lib/subtitle-layout';

describe('bottomSafeOffset', () => {
  it('keeps a minimum safe area for small players', () => {
    expect(bottomSafeOffset(200)).toBe(48);
  });

  it('scales with video height and caps at 64px', () => {
    expect(bottomSafeOffset(500)).toBe(60);
    expect(bottomSafeOffset(1080)).toBe(64);
  });
});

describe('clampOverlayBottom', () => {
  it('allows a subtitle below the video when the viewport has room', () => {
    expect(clampOverlayBottom(10, 800, 60)).toBe(10);
  });

  it('keeps the subtitle inside the viewport at the bottom', () => {
    expect(clampOverlayBottom(-20, 800, 60)).toBe(8);
    expect(clampOverlayBottom(900, 800, 60)).toBe(732);
  });

  it('handles a cue taller than the viewport', () => {
    expect(clampOverlayBottom(100, 100, 200)).toBe(8);
  });
});

describe('shouldShowSource', () => {
  it('compact hides source after a successful translation', () => {
    expect(shouldShowSource('compact', 'ok', '你好', 'こんにちは')).toBe(false);
  });

  it('compact keeps source while pending or failed', () => {
    expect(shouldShowSource('compact', 'pending', '', 'こんにちは')).toBe(true);
    expect(shouldShowSource('compact', 'failed', '', 'こんにちは')).toBe(true);
  });

  it('keeps existing bilingual/zh/source behavior', () => {
    expect(shouldShowSource('bilingual', 'ok', '你好', 'こんにちは')).toBe(true);
    expect(shouldShowSource('bilingual', 'ok', '你好', '你好')).toBe(false);
    expect(shouldShowSource('zh', 'ok', '你好', 'こんにちは')).toBe(false);
    expect(shouldShowSource('source', 'ok', '你好', 'こんにちは')).toBe(true);
  });
});
