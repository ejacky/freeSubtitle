import { describe, expect, it } from 'vitest';
import { parseTranslations } from '../src/lib/translate/parse';
import { LLM_PROFILE, MT_PROFILE, validateBatch } from '../src/lib/translate/validate';

describe('validateBatch', () => {
  it('accepts normal Chinese translations', () => {
    const parsed = parseTranslations('[{"i":1,"zh":"火车九点出发。"}]');
    const result = validateBatch(['The train leaves at nine.'], parsed, 'zh-CN');
    expect(result.ok).toBe(true);
    expect(result.translations[0]).toBe('火车九点出发。');
  });

  it('rejects missing lines', () => {
    const parsed = parseTranslations('[{"i":1,"zh":"你好"}]');
    const result = validateBatch(['One', 'Two'], parsed, 'zh-CN');
    expect(result.ok).toBe(false);
    expect(result.reasons[0]).toContain('缺少');
  });

  it('rejects English-only output for Chinese target', () => {
    const parsed = parseTranslations('[{"i":1,"zh":"The train leaves at nine."}]');
    const result = validateBatch(['The train leaves at nine.'], parsed, 'zh-CN');
    expect(result.ok).toBe(false);
  });

  it('rejects absurd length ratios', () => {
    const parsed = parseTranslations(`[{"i":1,"zh":"${'很'.repeat(200)}"}]`);
    const result = validateBatch(['Hi'], parsed, 'zh-CN');
    expect(result.ok).toBe(false);
  });

  it('allows a 4.13 ratio only under the MT profile', () => {
    const source = 'あ'.repeat(204);
    const parsed = parseTranslations(`[{"i":1,"zh":"${'很'.repeat(843)}"}]`);
    expect(validateBatch([source], parsed, 'zh-CN', LLM_PROFILE).ok).toBe(false);
    expect(validateBatch([source], parsed, 'zh-CN', MT_PROFILE).ok).toBe(true);
  });

  it('still rejects MT output beyond max length or ratio', () => {
    const source = 'あ'.repeat(200);
    const tooLong = parseTranslations(`[{"i":1,"zh":"${'很'.repeat(2001)}"}]`);
    expect(validateBatch([source], tooLong, 'zh-CN', MT_PROFILE).ok).toBe(false);
    const tooWide = parseTranslations(`[{"i":1,"zh":"${'很'.repeat(1100)}"}]`);
    expect(validateBatch([source], tooWide, 'zh-CN', MT_PROFILE).ok).toBe(false);
  });

  it('rejects markup under the MT profile', () => {
    const parsed = parseTranslations('<!DOCTYPE html><html><body>error</body></html>');
    expect(validateBatch(['あ'.repeat(50)], parsed, 'zh-CN', MT_PROFILE).ok).toBe(false);
  });
});
