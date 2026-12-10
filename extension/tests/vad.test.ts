import { describe, expect, it } from 'vitest';
import { VadSegmenter } from '../src/offscreen/vad';
import type { VadConfig } from '../src/lib/messaging/protocol';

const CONFIG: VadConfig = {
  frameMs: 20,
  startFrames: 3,
  silenceMs: 600,
  minSpeechMs: 300,
  maxSegmentMs: 8000,
  preRollMs: 200,
};

function tone(seconds: number, amplitude = 0.2): Float32Array {
  const n = Math.round(16000 * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.sin((2 * Math.PI * 220 * i) / 16000) * amplitude;
  return out;
}

function silence(seconds: number): Float32Array {
  return new Float32Array(Math.round(16000 * seconds));
}

describe('VadSegmenter', () => {
  it('ignores pure silence', () => {
    const segments: unknown[] = [];
    const vad = new VadSegmenter(CONFIG, (segment) => segments.push(segment));
    vad.push(silence(3));
    vad.flush();
    expect(segments).toHaveLength(0);
  });

  it('extracts one segment from silence + speech + silence', () => {
    const segments: { samples: Float32Array; t0: number; t1: number; rms: number }[] = [];
    const vad = new VadSegmenter(CONFIG, (segment) => segments.push(segment));
    vad.push(silence(1));
    vad.push(tone(2));
    vad.push(silence(1));
    vad.flush();
    expect(segments.length).toBeGreaterThanOrEqual(1);
    const segment = segments[0]!;
    expect(segment.samples.length).toBeGreaterThan(16000);
    expect(segment.rms).toBeGreaterThan(0.05);
    expect(segment.t0).toBeGreaterThan(0.5);
    expect(segment.t1).toBeGreaterThan(segment.t0);
  });

  it('reset drops buffered state without emitting', () => {
    const segments: unknown[] = [];
    const vad = new VadSegmenter(CONFIG, (segment) => segments.push(segment));
    vad.push(tone(2));
    vad.reset();
    vad.push(silence(1));
    vad.flush();
    expect(segments).toHaveLength(0);
  });

  it('reset restarts the sample clock so t0/t1 stay relative to the new run', () => {
    const segments: { t0: number; t1: number }[] = [];
    const vad = new VadSegmenter(CONFIG, (segment) => segments.push(segment));
    vad.push(silence(2));
    vad.push(tone(1));
    vad.push(silence(1));
    expect(segments.at(-1)!.t1).toBeGreaterThan(3.5);

    vad.reset();
    vad.push(tone(1));
    vad.push(silence(1));
    // The audio clock must restart at 0; session-manager re-anchors on seek.
    expect(segments.at(-1)!.t0).toBeLessThan(1);
    expect(segments.at(-1)!.t1).toBeLessThan(2.5);
  });

  it('splits very long continuous speech', () => {
    const segments: unknown[] = [];
    const vad = new VadSegmenter(CONFIG, (segment) => segments.push(segment));
    for (let i = 0; i < 12; i++) vad.push(tone(1));
    vad.flush();
    expect(segments.length).toBeGreaterThanOrEqual(2);
  });
});
