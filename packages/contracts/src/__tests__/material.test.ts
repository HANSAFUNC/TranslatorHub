import { describe, expect, it } from 'vitest';
import { materialImagePrompt, parseMaterialImageTranslation } from '../material';

describe('materialImagePrompt', () => {
  it('asks for one JSON object with per-locale translations and includes the glossary', () => {
    const { system, user } = materialImagePrompt({
      sourceLocale: 'zh-CN',
      targetLocales: ['en-US', 'ja-JP'],
      glossary: 'For en-US:\n课程 => Course (case-sensitive; never: Class)',
    });
    expect(system).toContain('Read every visible text segment');
    expect(system).toContain('"segments"');
    expect(system).toContain('no markdown fences');
    expect(user).toContain('Source language: zh-CN');
    expect(user).toContain('Target languages: en-US, ja-JP');
    expect(user).toContain('课程 => Course (case-sensitive; never: Class)');
  });

  it('omits an empty glossary section', () => {
    const { user } = materialImagePrompt({ sourceLocale: 'zh-CN', targetLocales: ['en-US'] });
    expect(user).not.toContain('Glossary');
  });
});

describe('parseMaterialImageTranslation', () => {
  const locales = ['en-US', 'ja-JP'];

  it('reads segments, keeps only requested locales and ignores extra fields', () => {
    const raw = '```json\n{"segments":[{"source":"立即支付","translations":{"en-US":"Pay now","ja-JP":"今すぐ支払う","fr-FR":"Payer"}},{"source":"确认订单","translations":{"en-US":"Confirm order"}}]}\n```';
    expect(parseMaterialImageTranslation(raw, locales)).toEqual([
      { source: '立即支付', translations: { 'en-US': 'Pay now', 'ja-JP': '今すぐ支払う' } },
      { source: '确认订单', translations: { 'en-US': 'Confirm order' } },
    ]);
  });

  it('accepts an empty segment list as a valid answer and rejects unparseable text', () => {
    expect(parseMaterialImageTranslation('{"segments":[]}', locales)).toEqual([]);
    expect(parseMaterialImageTranslation('no json here', locales)).toBeNull();
    expect(parseMaterialImageTranslation('{"segments":"bad"}', locales)).toBeNull();
  });

  it('drops segments with no source or no requested translation', () => {
    const raw = JSON.stringify({
      segments: [
        { source: ' ', translations: { 'en-US': 'x' } },
        { source: '课程', translations: { 'fr-FR': 'Cours' } },
        { source: '课程', translations: { 'en-US': '  Course  ' } },
      ],
    });
    expect(parseMaterialImageTranslation(raw, locales)).toEqual([
      { source: '课程', translations: { 'en-US': 'Course' } },
    ]);
  });
});
