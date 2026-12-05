import { describe, expect, it } from 'vitest';
import { mediaKeyFor, trackProgress, usableProgress } from '../src/lib/media-key';
import type { VideoInfo } from '../src/types';

const base: VideoInfo = {
  area: 100,
  width: 10,
  height: 10,
  paused: false,
  currentTime: 0,
  duration: 30,
  pageUrl: 'https://example.com/watch/1',
  videoIndex: 0,
  src: 'https://cdn.example.com/video.mp4?token=abc',
  drm: false,
};

describe('media identity', () => {
  it('is stable across query-string changes', async () => {
    const a = await mediaKeyFor(base);
    const b = await mediaKeyFor({ ...base, src: 'https://cdn.example.com/video.mp4?token=xyz' });
    expect(a).toBe(b);
  });

  it('changes for another video or page', async () => {
    const baseKey = await mediaKeyFor(base);
    expect(await mediaKeyFor({ ...base, videoIndex: 1 })).not.toBe(baseKey);
    expect(await mediaKeyFor({ ...base, duration: 60 })).not.toBe(baseKey);
    expect(await mediaKeyFor({ ...base, pageUrl: 'https://example.com/watch/2' })).not.toBe(baseKey);
  });

  it('computes coverage and usable coverage separately', () => {
    const cues = [
      { start: 0, end: 10, zh: '中文' },
      { start: 10, end: 20, zh: '' },
    ];
    expect(trackProgress(cues, 40)).toBeCloseTo(0.5);
    expect(usableProgress(cues, 40)).toBeCloseTo(0.25);
  });
});
