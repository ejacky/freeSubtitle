import { describe, expect, it, vi } from 'vitest';
import { resetSettingsAndSession } from '../src/background/settings-actions';
import type { Settings } from '../src/lib/settings/schema';

const settings = { version: 3 } as Settings;

describe('resetSettingsAndSession', () => {
  it('stops an active session before reset', async () => {
    const order: string[] = [];
    const stop = vi.fn(async () => { order.push('stop'); });
    const reset = vi.fn(async () => { order.push('reset'); return settings; });
    const apply = vi.fn(() => { order.push('apply'); });
    await resetSettingsAndSession({
      activeTabId: 1,
      stop,
      reset,
      apply,
      secrets: {},
    });
    expect(order).toEqual(['stop', 'reset', 'apply']);
  });

  it('does not stop without an active session', async () => {
    const stop = vi.fn(async () => undefined);
    await resetSettingsAndSession({
      stop,
      reset: async () => settings,
      apply: vi.fn(),
      secrets: {},
    });
    expect(stop).not.toHaveBeenCalled();
  });
});
