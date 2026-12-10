import { describe, expect, it } from 'vitest';
import { SubtitleOverlay } from '../src/content/overlay';
import { DEFAULT_SETTINGS } from '../src/lib/settings/defaults';
import type { Settings } from '../src/lib/settings/schema';
import type { Cue, Layout, TrackCue } from '../src/types';

interface FakeEl {
  textContent: string;
  hidden: boolean;
  className: string;
  classList: { toggle: () => void; remove: () => void; add: () => void };
}

function fakeEl(): FakeEl {
  return {
    textContent: '',
    hidden: false,
    className: '',
    classList: { toggle: () => undefined, remove: () => undefined, add: () => undefined },
  };
}

interface Internals {
  srcEl: FakeEl;
  zhEl: FakeEl;
  zhTextEl: FakeEl;
  badgeEl: FakeEl;
  sourceBadgeEl: FakeEl;
  cueEl: FakeEl;
  lastKey: string;
  sourceCues: Map<string, Cue>;
  paint: (cue: Cue | undefined, isLive: boolean, layout: Layout) => void;
}

const translated: TrackCue = { id: 'c1', start: 0, end: 1, src: 'こんにちは', zh: '你好', status: 'ok' };

function overlayWith(layout: Layout): { internals: Internals; overlay: SubtitleOverlay } {
  const settings: Settings = structuredClone(DEFAULT_SETTINGS);
  settings.output.layout = layout;
  const overlay = new SubtitleOverlay(settings);
  overlay.loadTrack([translated]);
  const internals = overlay as unknown as Internals;
  internals.srcEl = fakeEl();
  internals.zhEl = fakeEl();
  internals.zhTextEl = fakeEl();
  internals.badgeEl = fakeEl();
  internals.sourceBadgeEl = fakeEl() as FakeEl;
  internals.cueEl = fakeEl();
  return { internals, overlay };
}

function paintWith(layout: Layout): Internals {
  const { internals } = overlayWith(layout);
  const cue = internals.sourceCues.get('c1')!;
  internals.paint(cue, false, layout);
  return internals;
}

describe('overlay display mode', () => {
  it('compact shows only Chinese once translated', () => {
    const internals = paintWith('compact');
    expect(internals.srcEl.textContent).toBe('');
    expect(internals.zhTextEl.textContent).toBe('你好');
  });

  it('bilingual shows both lines', () => {
    const internals = paintWith('bilingual');
    expect(internals.srcEl.textContent).toBe('こんにちは');
    expect(internals.zhTextEl.textContent).toBe('你好');
  });

  it('zh never shows Japanese', () => {
    const internals = paintWith('zh');
    expect(internals.srcEl.textContent).toBe('');
    expect(internals.zhTextEl.textContent).toBe('你好');
  });

  it('source shows only Japanese', () => {
    const internals = paintWith('source');
    expect(internals.srcEl.textContent).toBe('こんにちは');
    expect(internals.zhTextEl.textContent).toBe('');
  });

  it('setSettings invalidates the paint cache so a layout change repaints', () => {
    const { internals, overlay } = overlayWith('compact');
    internals.lastKey = 'cue:c1:你好:ok:compact';
    const next = structuredClone(DEFAULT_SETTINGS);
    next.output.layout = 'bilingual';
    overlay.setSettings(next);
    expect(internals.lastKey).toBe('');
  });
});
