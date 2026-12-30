import { describe, expect, it } from 'vitest';
import {
  isZhOrEnLocale,
  materialRecognizePrompt,
  materialTranslatePrompt,
  parseMaterialRecognition,
  parseMaterialTranslations,
} from '../material';

describe('materialRecognizePrompt', () => {
  it('asks for zh/en base segments in one JSON object and includes the glossary', () => {
    const { system, user } = materialRecognizePrompt({
      glossary: 'For en-US:\n课程 => Course (case-sensitive; never: Class)',
    });
    expect(system).toContain('"zh"');
    expect(system).toContain('"en"');
    expect(system).toContain('no markdown fences');
    expect(user).toContain('课程 => Course (case-sensitive; never: Class)');
  });

  it('omits an empty glossary section', () => {
    const { user } = materialRecognizePrompt({});
    expect(user).not.toContain('Glossary');
  });
});

describe('parseMaterialRecognition', () => {
  it('reads zh/en segments and ignores empty or malformed entries', () => {
    const raw =
      '```json\n{"segments":[{"zh":"立即支付","en":"Pay now"},{"zh":"","en":""},{"zh":"确认订单","en":""}]}\n```';
    expect(parseMaterialRecognition(raw)).toEqual([
      { zh: '立即支付', en: 'Pay now' },
      { zh: '确认订单', en: '' },
    ]);
  });

  it('accepts an empty segment list and rejects unparseable text', () => {
    expect(parseMaterialRecognition('{"segments":[]}')).toEqual([]);
    expect(parseMaterialRecognition('no json here')).toBeNull();
    expect(parseMaterialRecognition('{"segments":"bad"}')).toBeNull();
  });
});

describe('materialTranslatePrompt and parseMaterialTranslations', () => {
  it('passes both zh and en bases with target locales and glossary', () => {
    const { system, user } = materialTranslatePrompt({
      segments: [{ zh: '立即支付', en: 'Pay now' }],
      targetLocales: ['ja-JP', 'fr-FR'],
      glossary: 'For ja-JP:\n立即支付 => 今すぐ支払う',
    });
    expect(system).toContain('parallel references');
    expect(system).toContain('"translations"');
    expect(user).toContain('Target languages: ja-JP, fr-FR');
    expect(user).toContain('立即支付');
    expect(user).toContain('Pay now');
    expect(user).toContain('今すぐ支払う');
  });

  it('aligns translations back to base segments and keeps only requested locales', () => {
    const base = [
      { zh: '立即支付', en: 'Pay now' },
      { zh: '确认订单', en: 'Confirm order' },
    ];
    const raw = JSON.stringify({
      segments: [
        { zh: '立即支付', en: 'Pay now', translations: { 'ja-JP': '今すぐ支払う', 'fr-FR': 'Payer' } },
        { zh: '确认订单', en: 'Confirm order', translations: { 'ja-JP': '注文を確認' } },
      ],
    });
    expect(parseMaterialTranslations(raw, base, ['ja-JP'])).toEqual([
      { zh: '立即支付', en: 'Pay now', translations: { 'ja-JP': '今すぐ支払う' } },
      { zh: '确认订单', en: 'Confirm order', translations: { 'ja-JP': '注文を確認' } },
    ]);
  });

  it('rejects unparseable or empty answers for a non-empty base', () => {
    const base = [{ zh: '立即支付', en: 'Pay now' }];
    expect(parseMaterialTranslations('{"segments":[]}', base, ['ja-JP'])).toBeNull();
    expect(parseMaterialTranslations('not json', base, ['ja-JP'])).toBeNull();
    expect(parseMaterialTranslations('{"segments":[]}', [], ['ja-JP'])).toEqual([]);
  });
});

describe('isZhOrEnLocale', () => {
  it('recognises Chinese and English locale tags in any spelling', () => {
    expect(isZhOrEnLocale('zh-CN')).toBe(true);
    expect(isZhOrEnLocale('zh-Hans')).toBe(true);
    expect(isZhOrEnLocale('en-US')).toBe(true);
    expect(isZhOrEnLocale('en')).toBe(true);
    expect(isZhOrEnLocale('ja-JP')).toBe(false);
    expect(isZhOrEnLocale('fr-FR')).toBe(false);
  });
});
