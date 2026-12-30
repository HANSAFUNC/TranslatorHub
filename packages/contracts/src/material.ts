/**
 * Image material translation: first recognize the image's text into editable Chinese and English
 * bases, then translate the other project languages from those two bases.
 *
 * Kept separate from translation keys: a material is an uploaded picture, not a string with a key,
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

/** Chinese and English locales are the editable base languages; everything else is translated from them. */
export function isZhOrEnLocale(locale: string): boolean {
  return /^(zh|en)(?:[-_]|$)/i.test(locale.trim());
}

/** The two editable base texts produced by the recognition step for one image text block. */
export interface MaterialBaseSegment {
  zh: string;
  en: string;
}

/** A base segment plus translations into the project's other target languages. */
export interface MaterialTranslatedSegment extends MaterialBaseSegment {
  translations: Record<string, string>;
}

/**
 * Recognition prompt: extract visible text and produce both Chinese and English versions.
 *
 * If the picture is Chinese, `zh` is the visible text and `en` its translation; if English, the
 * reverse; bilingual blocks keep each language as shown. The user can edit both before translating
 * any other language.
 */
export function materialRecognizePrompt(input: { glossary?: string }): { system: string; user: string } {
  const system =
    'You are a professional OCR and localisation engine. Read every visible text segment in the image in reading order, exactly as written. ' +
    'For each segment return a JSON object with two fields: "zh" (the Chinese text) and "en" (the English text). ' +
    'If the image text is Chinese, put it exactly in "zh" and its natural English translation in "en". ' +
    'If the image text is English, put it exactly in "en" and its natural Chinese translation in "zh". ' +
    'If both languages appear, keep each language as shown. ' +
    'Return only one JSON object, with no prose, no numbering and no markdown fences, in this exact shape: ' +
    '{"segments":[{"zh":"<Chinese text>","en":"<English text>"}]} ' +
    'Keep separate text blocks as separate segments; do not merge or invent text. ' +
    'Preserve placeholders, numbers, prices, URLs and markup exactly. ' +
    'If the image contains no readable text, return {"segments":[]}.';
  const user = [
    input.glossary ? `Glossary (use these translations when the corresponding term appears):\n${input.glossary}` : '',
    'Read the image and return the JSON object only.',
  ]
    .filter(Boolean)
    .join('\n');
  return { system, user };
}

/** Read the recognition answer; null means the model did not return a parseable segments array. */
export function parseMaterialRecognition(raw: string): MaterialBaseSegment[] | null {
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
  const result: MaterialBaseSegment[] = [];
  for (const item of segments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const zh = typeof record.zh === 'string' ? record.zh.trim() : '';
    const en = typeof record.en === 'string' ? record.en.trim() : '';
    if (!zh && !en) continue;
    result.push({ zh, en });
  }
  return result;
}

/**
 * Prompt for translating the editable zh/en bases into the remaining target languages.
 *
 * Both bases travel together as parallel references so an edited English term can guide the other
 * languages instead of being ignored in favour of a stale recognition.
 */
export function materialTranslatePrompt(input: {
  segments: readonly MaterialBaseSegment[];
  targetLocales: readonly string[];
  glossary?: string;
}): { system: string; user: string } {
  const system =
    'You are a professional software localisation engine. For each segment below you are given the Chinese text ("zh") and the English text ("en") as parallel references. ' +
    'Translate each segment into every requested target language, keeping the same segment order and using both references; when they differ in nuance, keep the shared meaning and prefer the terminology in the glossary. ' +
    'Return only one JSON object, with no prose, no numbering and no markdown fences, in this exact shape: ' +
    '{"segments":[{"zh":"...","en":"...","translations":{"<targetLocale>":"<translated text>"}}]} ' +
    "Copy each segment's zh and en values back unchanged. Preserve placeholders, numbers, prices, URLs and markup exactly. " +
    'If the input has no segments, return {"segments":[]}.';
  const user = [
    `Target languages: ${input.targetLocales.join(', ')}`,
    input.glossary
      ? `Glossary (use the translation for each target locale when the source term appears; obey case-sensitivity and forbidden wording notes):\n${input.glossary}`
      : '',
    `Segments:\n${JSON.stringify(
      input.segments.map((segment) => ({ zh: segment.zh, en: segment.en })),
      null,
      2,
    )}`,
    'Return the JSON object only.',
  ]
    .filter(Boolean)
    .join('\n');
  return { system, user };
}

/**
 * Read the translation answer, aligning translations back to the base segments by position.
 *
 * Returns null when the answer is not a parseable `{segments:[...]}` object, or when it returns no
 * segments for a non-empty input.
 */
export function parseMaterialTranslations(
  raw: string,
  base: readonly MaterialBaseSegment[],
  targetLocales: readonly string[],
): MaterialTranslatedSegment[] | null {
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
  const parsedSegments = (parsed as Record<string, unknown>).segments;
  if (!Array.isArray(parsedSegments)) return null;
  if (base.length && !parsedSegments.length) return null;
  const result: MaterialTranslatedSegment[] = [];
  for (let index = 0; index < base.length; index += 1) {
    const segment = base[index]!;
    const candidate =
      parsedSegments[index] && typeof parsedSegments[index] === 'object' && !Array.isArray(parsedSegments[index])
        ? (parsedSegments[index] as Record<string, unknown>)
        : null;
    const rawTranslations =
      candidate?.translations && typeof candidate.translations === 'object' && !Array.isArray(candidate.translations)
        ? (candidate.translations as Record<string, unknown>)
        : {};
    const translations: Record<string, string> = {};
    for (const locale of targetLocales) {
      const value = rawTranslations[locale];
      if (typeof value === 'string' && value.trim()) translations[locale] = value.trim();
    }
    result.push({ zh: segment.zh, en: segment.en, translations });
  }
  return result;
}
