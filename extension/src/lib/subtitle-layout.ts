import type { Layout } from '../types';

/** Space reserved above the video's native controls, relative to video height. */
export function bottomSafeOffset(videoHeight: number): number {
  return Math.min(64, Math.max(48, videoHeight * 0.12));
}

/** Keep a dragged subtitle inside the viewport, even below the video. */
export function clampOverlayBottom(
  desiredBottom: number,
  viewportHeight: number,
  cueHeight: number,
): number {
  const minBottom = 8;
  const maxBottom = Math.max(minBottom, viewportHeight - cueHeight - 8);
  return Math.min(Math.max(desiredBottom, minBottom), maxBottom);
}

export function shouldShowSource(
  layout: Layout,
  status: 'ok' | 'pending' | 'failed' | 'source',
  zh: string,
  source: string,
): boolean {
  if (!source.trim()) return false;
  if (layout === 'zh') return false;
  if (layout === 'source') return true;
  const same = Boolean(zh && zh.trim() === source.trim());
  if (layout === 'bilingual') return !same;
  // compact: original is only needed while translating or when it failed.
  if (status === 'pending' || status === 'failed') return true;
  return !zh.trim();
}
