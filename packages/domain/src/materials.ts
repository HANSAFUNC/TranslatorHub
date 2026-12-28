import { ErrorCode, LocaleHubError, MAX_MATERIAL_BYTES, type MaterialImageType } from '@localehub/contracts';
import { termTarget, type ResolvedTerm } from './glossary';

const DATA_URL = /^data:(?:[\w.+-]+\/[\w.+-]+)?(?:;[\w.+-]+=[\w.+-]*)*;base64,/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Detect the accepted material formats from their bytes; the declared mime type is never trusted. */
export function detectMaterialImageType(bytes: Uint8Array): MaterialImageType | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export interface DecodedMaterialImage {
  /** Normalised base64, without the data-URL prefix or whitespace. */
  base64: string;
  mimeType: MaterialImageType;
  byteSize: number;
}

/**
 * Validate an uploaded image before it reaches the model or a provider.
 *
 * Same discipline as a mockup upload: size is checked before decoding, the format comes from magic
 * bytes rather than the caller's mime type, and an unsupported file is refused with what is accepted.
 */
export function decodeMaterialImage(input: { imageBase64: string }): DecodedMaterialImage {
  const raw = input.imageBase64.trim().replace(DATA_URL, '').replace(/\s+/g, '');
  if (!raw) {
    throw new LocaleHubError(ErrorCode.VALIDATION_ERROR, '图片内容为空', 422);
  }
  if (!BASE64.test(raw)) {
    throw new LocaleHubError(ErrorCode.VALIDATION_ERROR, '图片不是有效的 base64（不能有换行或 URL-safe 字符）', 422);
  }
  const estimated = Math.floor((raw.length * 3) / 4);
  if (estimated > MAX_MATERIAL_BYTES + 3) {
    throw new LocaleHubError(
      ErrorCode.VALIDATION_ERROR,
      `图片约 ${Math.round(estimated / 1024)} KB，超过 ${Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)} MB 上限`,
      413,
      { limitBytes: MAX_MATERIAL_BYTES, actualBytes: estimated },
    );
  }
  const bytes = Buffer.from(raw, 'base64');
  if (!bytes.length) {
    throw new LocaleHubError(ErrorCode.VALIDATION_ERROR, '图片解码后为空', 422);
  }
  if (bytes.length > MAX_MATERIAL_BYTES) {
    throw new LocaleHubError(
      ErrorCode.VALIDATION_ERROR,
      `图片 ${Math.round(bytes.length / 1024)} KB，超过 ${Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)} MB 上限`,
      413,
      { limitBytes: MAX_MATERIAL_BYTES, actualBytes: bytes.length },
    );
  }
  const mimeType = detectMaterialImageType(new Uint8Array(bytes));
  if (!mimeType) {
    throw new LocaleHubError(
      ErrorCode.UNSUPPORTED_FORMAT,
      '不支持的图片格式：只接受 PNG、JPEG、WebP',
      422,
      { accepted: ['image/png', 'image/jpeg', 'image/webp'] },
    );
  }
  return { base64: raw, mimeType, byteSize: bytes.length };
}

/**
 * Format the resolved project/org glossary for the image prompt, one section per target locale.
 *
 * Mirrors the spacing rules the text translation prompt gets: case sensitivity and forbidden
 * renderings travel with the term, and a locale with no applicable term gets no empty section.
 */
export function materialGlossaryLines(terms: readonly ResolvedTerm[], targetLocales: readonly string[]): string {
  const sections: string[] = [];
  for (const locale of targetLocales) {
    const lines: string[] = [];
    for (const term of terms) {
      const translation = termTarget(term, locale);
      if (!translation) continue;
      const notes: string[] = [];
      if (term.caseSensitive) notes.push('case-sensitive');
      const forbidden = term.forbiddenTargets?.[locale] ?? [];
      if (forbidden.length) notes.push(`never: ${forbidden.join(', ')}`);
      lines.push(`${term.term} => ${translation}${notes.length ? ` (${notes.join('; ')})` : ''}`);
    }
    if (lines.length) sections.push(`For ${locale}:\n${lines.join('\n')}`);
  }
  return sections.join('\n');
}
