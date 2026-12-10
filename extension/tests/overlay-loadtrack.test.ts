import { describe, expect, it } from 'vitest';
import { SubtitleOverlay } from '../src/content/overlay';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import type { TrackCue } from '../src/types';

interface Internals {
  translated: Map<string, { zh: string; status: string }>;
}

function cue(id: string, status: TrackCue['status'], zh = ''): TrackCue {
  return { id, start: 0, end: 1, src: 'テスト', zh, status };
}

describe('overlay cached cue display', () => {
  it('shows a cached pending cue as untranslated instead of forever "翻译中"', () => {
    const overlay = new SubtitleOverlay(structuredClone(DEFAULT_SETTINGS));
    overlay.loadTrack([cue('a', 'pending'), cue('b', 'ok', '测试'), cue('c', 'failed')]);
    const { translated } = overlay as unknown as Internals;
    expect(translated.get('a')?.status).toBe('failed');
    expect(translated.get('b')?.status).toBe('ok');
    expect(translated.get('c')?.status).toBe('failed');
  });
});
