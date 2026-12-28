import { describe, expect, it } from 'vitest';
import { MAX_MATERIAL_BYTES } from '@localehub/contracts';
import { decodeMaterialImage, detectMaterialImageType, materialGlossaryLines } from '../materials';
import type { ResolvedTerm } from '../glossary';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);

describe('material image decoding', () => {
  it('detects PNG, JPEG and WebP from bytes, not from a declared mime type', () => {
    expect(detectMaterialImageType(PNG)).toBe('image/png');
    expect(detectMaterialImageType(JPEG)).toBe('image/jpeg');
    expect(detectMaterialImageType(WEBP)).toBe('image/webp');
    expect(detectMaterialImageType(Buffer.from('hello'))).toBeNull();
  });

  it('strips a data URL and returns normalised base64 with detected mime type', () => {
    const decoded = decodeMaterialImage({ imageBase64: `data:image/png;base64,${PNG.toString('base64')}` });
    expect(decoded.mimeType).toBe('image/png');
    expect(decoded.base64).toBe(PNG.toString('base64'));
    expect(decoded.byteSize).toBe(PNG.length);
  });

  it('refuses empty, invalid, unsupported and oversized images', () => {
    expect(() => decodeMaterialImage({ imageBase64: '   ' })).toThrow(/为空/);
    expect(() => decodeMaterialImage({ imageBase64: 'not-base64!' })).toThrow(/base64/);
    expect(() => decodeMaterialImage({ imageBase64: Buffer.from('GIF89a').toString('base64') })).toThrow(/只接受 PNG/);
    const huge = Buffer.alloc(MAX_MATERIAL_BYTES + 1, 0);
    expect(() => decodeMaterialImage({ imageBase64: huge.toString('base64') })).toThrow(/超过/);
  });
});

describe('materialGlossaryLines', () => {
  const term = (overrides: Partial<ResolvedTerm>): ResolvedTerm => ({
    id: 't1',
    term: '课程',
    translations: { 'en-US': 'Course', 'ja-JP': 'コース' },
    caseSensitive: false,
    status: 'APPROVED',
    doNotTranslate: false,
    forbiddenTargets: {},
    scope: 'organization',
    ...overrides,
  });

  it('formats terms per target locale, carrying case-sensitivity and forbidden notes', () => {
    const lines = materialGlossaryLines(
      [
        term({ caseSensitive: true, forbiddenTargets: { 'en-US': ['Class', 'Lesson'] } }),
        term({ id: 't2', term: '品牌', translations: {}, doNotTranslate: true }),
        term({ id: 't3', term: '无译文', translations: {} }),
      ],
      ['en-US', 'ja-JP'],
    );
    expect(lines).toBe(
      'For en-US:\n课程 => Course (case-sensitive; never: Class, Lesson)\n品牌 => 品牌\nFor ja-JP:\n课程 => コース (case-sensitive)\n品牌 => 品牌',
    );
  });

  it('returns nothing when no term applies to the target locales', () => {
    expect(materialGlossaryLines([term({ translations: {} })], ['en-US'])).toBe('');
  });
});
