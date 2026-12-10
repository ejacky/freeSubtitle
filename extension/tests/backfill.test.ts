import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKFILL_ALARM,
  runBackfillTick,
  syncBackfillAlarm,
} from '../src/background/backfill';
import { clearBacklog, resetDbForTests, saveSegment, setIdbFactory } from '../src/lib/backlog-store';

function installChrome(alarms: { get: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> }): void {
  vi.stubGlobal('chrome', {
    storage: { local: { get: async () => ({}) } },
    alarms,
  });
}

describe('backfill worker', () => {
  beforeEach(async () => {
    setIdbFactory(globalThis.indexedDB);
    await resetDbForTests();
    await clearBacklog();
  });

  it('is a no-op when the backlog is empty', async () => {
    installChrome({ get: vi.fn(async () => undefined), create: vi.fn(), clear: vi.fn() });
    await expect(runBackfillTick(100)).resolves.toEqual({ translated: 0, recognized: 0 });
  });

  it('arms the alarm only while there is work', async () => {
    const alarms = {
      get: vi.fn(async (): Promise<{ name: string } | undefined> => undefined),
      create: vi.fn(async () => undefined),
      clear: vi.fn(),
    };
    installChrome(alarms);

    await saveSegment({
      id: '1.00-2.00',
      mediaKey: 'm1',
      timelineVersion: 2,
      start: 1,
      end: 2,
      t0: 1,
      t1: 2,
      wav: new ArrayBuffer(8),
      attempts: 0,
      createdAt: Date.now(),
    });
    await syncBackfillAlarm();
    expect(alarms.create).toHaveBeenCalledWith(BACKFILL_ALARM, { periodInMinutes: 1 });

    await clearBacklog();
    alarms.get.mockResolvedValue({ name: BACKFILL_ALARM });
    await syncBackfillAlarm();
    expect(alarms.clear).toHaveBeenCalledWith(BACKFILL_ALARM);
  });
});
