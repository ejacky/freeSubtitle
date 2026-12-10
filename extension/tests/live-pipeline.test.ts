import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LivePipeline, type PipelineTask } from '../src/lib/live-pipeline';

function task(seq: number, generation = 0): PipelineTask {
  return {
    seq,
    wav: new ArrayBuffer(8),
    t0: seq,
    t1: seq + 1,
    start: seq,
    end: seq + 1,
    generation,
    epoch: 1,
    persist: true,
  };
}

/** Resolves after `ms` of (fake) timer time. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settle(times = 60): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

describe('LivePipeline', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps ASR running while translations pile up', async () => {
    const texts: number[] = [];
    const translated: number[] = [];
    const pipeline = new LivePipeline({
      transcribe: async () => 'テスト',
      onText: (t) => texts.push(t.seq),
      translate: async () => {
        await delay(2_000);
        return { zh: '测试', status: 'ok' as const };
      },
      onTranslated: (t) => translated.push(t.seq),
    });

    // Default ASR queue holds 8: one in flight + 7 waiting, the rest would spill.
    for (let i = 0; i < 8; i++) pipeline.push(task(i));
    await settle();

    // All eight ASR calls finished while the first translation is still pending.
    expect(texts).toHaveLength(8);
    expect(translated).toHaveLength(0);
    expect(pipeline.stats().translateQueue).toBeGreaterThan(0);

    vi.advanceTimersByTime(2_000);
    await settle();
    expect(translated).toHaveLength(1);
  });

  it('never runs two ASR calls at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const pipeline = new LivePipeline({
      transcribe: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await delay(10);
        inFlight--;
        return 'テスト';
      },
      onText: () => undefined,
      translate: async () => ({ zh: '测试', status: 'ok' as const }),
      onTranslated: () => undefined,
    });

    for (let i = 0; i < 5; i++) pipeline.push(task(i));
    vi.advanceTimersByTime(100);
    await settle();
    expect(peak).toBe(1);
  });

  it('spills instead of growing the ASR queue past its limit', async () => {
    const spilled: number[] = [];
    const pipeline = new LivePipeline(
      {
        transcribe: async () => {
          await delay(10_000);
          return 'テスト';
        },
        onText: () => undefined,
        translate: async () => ({ zh: '测试', status: 'ok' as const }),
        onTranslated: () => undefined,
        onSpill: (t) => spilled.push(t.seq),
      },
      { asr: 2, translate: 2 },
    );

    for (let i = 0; i < 5; i++) pipeline.push(task(i));
    // One is in flight, two are queued, the rest spilled to the backlog.
    expect(spilled).toHaveLength(2);
    expect(pipeline.stats().spilled).toBe(2);
  });

  it('keeps spilled tasks instead of dropping them', async () => {
    const texts: number[] = [];
    const pipeline = new LivePipeline(
      {
        transcribe: async () => 'テスト',
        onText: (t) => texts.push(t.seq),
        translate: async () => ({ zh: '测试', status: 'ok' as const }),
        onTranslated: () => undefined,
      },
      { asr: 2, translate: 2 },
    );

    for (let i = 0; i < 6; i++) pipeline.push(task(i));
    await settle();
    expect(texts.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('drops work from aborted generations and never delivers its results', async () => {
    const texts: number[] = [];
    const pipeline = new LivePipeline({
      transcribe: async () => 'テスト',
      onText: (t) => texts.push(t.seq),
      translate: async () => {
        await delay(100);
        return { zh: '测试', status: 'ok' as const };
      },
      onTranslated: () => undefined,
    });

    pipeline.push(task(0, 0));
    pipeline.abortGeneration(1);
    pipeline.push(task(1, 1));
    await settle();

    expect(texts).toEqual([1]);
  });

  it('spills translation tasks when that queue is full', async () => {
    const spilled: number[] = [];
    const pipeline = new LivePipeline(
      {
        transcribe: async () => 'テスト',
        onText: () => undefined,
        translate: async () => {
          await delay(1_000);
          return { zh: '测试', status: 'ok' as const };
        },
        onTranslated: () => undefined,
        onTranslateSpill: (_t, text) => spilled.push(text.length),
      },
      { asr: 8, translate: 2 },
    );

    for (let i = 0; i < 5; i++) pipeline.push(task(i));
    await settle();
    expect(spilled.length).toBeGreaterThan(0);
  });

  it('carries the persist flag through both stages', async () => {
    const seen: boolean[] = [];
    const pipeline = new LivePipeline({
      transcribe: async (t) => {
        seen.push(t.persist);
        return 'テスト';
      },
      onText: () => undefined,
      translate: async (t) => {
        seen.push(t.persist);
        return { zh: '测试', status: 'ok' as const };
      },
      onTranslated: () => undefined,
    });

    pipeline.push({ ...task(0), persist: false });
    await settle();
    expect(seen).toEqual([false, false]);
  });
});
