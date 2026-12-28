/**
 * Image material translation: upload one image, read its text with the vision model and translate
 * it into the project's target languages.
 *
 * Kept separate from translation keys: a material is a one-off picture, not a string with a key,
 * status or repository path. The only project resource it reuses is the glossary.
 */

export const MATERIAL_IMAGE_TYPES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
} as const;

export type MaterialImageType = keyof typeof MATERIAL_IMAGE_TYPES;

/** A material image can be larger than a UI sketch, but still rides a base64 JSON request. */
export const MAX_MATERIAL_BYTES = 4 * 1024 * 1024;
/** Base64 expands the image by ~4/3; the whole request ceiling leaves room for the envelope. */
export const MAX_MATERIAL_REQUEST_BYTES = 6 * 1024 * 1024;

/** One text block read from the image, with the translation in each requested locale. */
export interface MaterialImageSegment {
  source: string;
  translations: Record<string, string>;
}

/**
 * The prompt sent alongside the image.
 *
 * The glossary is optional and already formatted per target locale by the caller; the model is told
 * to return one segment per visible text block so the UI can show original and translation beside
 * each other without guessing where a line came from.
 */
export function materialImagePrompt(input: {
  sourceLocale: string;
  targetLocales: readonly string[];
  glossary?: string;
}): { system: string; user: string } {
  const system =
    'You are a professional image localisation engine. ' +
    'Read every visible text segment in the image in reading order, exactly as written. ' +
    'Translate each segment into every requested target language. ' +
    'Return only one JSON object, with no prose, no numbering and no markdown fences, in this exact shape: ' +
    '{"segments":[{"source":"<text visible in the image>","translations":{"<targetLocale>":"<translated text>"}}]} ' +
    'Keep the original text in `source`. Keep separate text blocks as separate segments; do not merge or invent text. ' +
    'Preserve placeholders, numbers, prices, URLs and markup exactly. ' +
    'If the image contains no readable text, return {"segments":[]}.';
  const user = [
    `Source language: ${input.sourceLocale}`,
    `Target languages: ${input.targetLocales.join(', ')}`,
    input.glossary
      ? `Glossary (use the translation for each target locale when the source term appears; obey case-sensitivity and forbidden wording notes):\n${input.glossary}`
      : '',
    'Translate all visible text in the attached image and return the JSON object only.',
  ]
    .filter(Boolean)
    .join('\n');
  return { system, user };
}

/**
 * Parse the model's JSON answer into segments for the requested locales.
 *
 * Returns null when the answer is not a parseable `{segments: [...]}` object (so the API can report
 * a model failure), and an empty array when the model legitimately found no text in the image.
 */
export function parseMaterialImageTranslation(
  raw: string,
  targetLocales: readonly string[],
): MaterialImageSegment[] | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const segments = (parsed as Record<string, unknown>).segments;
  if (!Array.isArray(segments)) return null;
  const result: MaterialImageSegment[] = [];
  for (const item of segments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const source = typeof record.source === 'string' ? record.source.trim() : '';
    if (!source) continue;
    const rawTranslations =
      record.translations && typeof record.translations === 'object' && !Array.isArray(record.translations)
        ? (record.translations as Record<string, unknown>)
        : {};
    const translations: Record<string, string> = {};
    for (const locale of targetLocales) {
      const value = rawTranslations[locale];
      if (typeof value === 'string' && value.trim()) translations[locale] = value.trim();
    }
    if (Object.keys(translations).length) result.push({ source, translations });
  }
  return result;
}
