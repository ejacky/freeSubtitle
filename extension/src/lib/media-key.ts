import type { VideoInfo } from '../types';
import { sha256Hex } from './hash';

function normalizeSrc(src?: string): string {
  if (!src) return 'none';
  if (src.startsWith('blob:') || src.startsWith('data:') || src.startsWith('mediastream:')) {
    return src.split(':')[0]!;
  }
  try {
    const url = new URL(src);
    return `${url.origin}${url.pathname}`;
  } catch {
    return src.split('?')[0] ?? 'none';
  }
}

/** Stable identity for a video across reloads and service-worker restarts. */
export function videoIdentity(video: VideoInfo): string {
  const page = (() => {
    try {
      const url = new URL(video.topPageUrl ?? video.pageUrl ?? '');
      return `${url.origin}${url.pathname}`;
    } catch {
      return video.topPageUrl ?? video.pageUrl ?? '';
    }
  })();
  return [
    page,
    video.pageUrl ?? '',
    String(video.videoIndex ?? 0),
    String(Math.round((video.duration || 0) * 10) / 10),
    normalizeSrc(video.src),
  ].join('|');
}

export async function mediaKeyFor(video: VideoInfo): Promise<string> {
  return sha256Hex(`v2|${videoIdentity(video)}`);
}

export function trackProgress(cues: Array<{ start: number; end: number }>, duration: number): number {
  if (!duration) return 0;
  const covered = cues.reduce((sum, cue) => sum + Math.max(0, cue.end - cue.start), 0);
  return Math.min(1, covered / duration);
}

export function usableProgress(
  cues: Array<{ start: number; end: number; zh?: string }>,
  duration: number,
): number {
  if (!duration) return 0;
  const covered = cues
    .filter((cue) => Boolean(cue.zh))
    .reduce((sum, cue) => sum + Math.max(0, cue.end - cue.start), 0);
  return Math.min(1, covered / duration);
}
