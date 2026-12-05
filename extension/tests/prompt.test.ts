import { describe, expect, it } from 'vitest';
import { buildSingleMessages } from '../src/lib/translate/prompt';

describe('prompt', () => {
  it('builds a minimal single-line request', () => {
    const { messages } = buildSingleMessages('The train leaves at nine.', ['Previous line']);
    expect(messages[0]?.role).toBe('system');
    expect(messages[1]?.content).toContain('The train leaves at nine.');
  });
});
