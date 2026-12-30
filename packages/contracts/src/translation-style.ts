/**
 * How a translation should read, and how many of them to offer.
 *
 * A translator asked for one value gets the model's first idea, which is usually the most literal one.
 * The field round asked for the two things that follow from that: a **choice of register** — the same
 * button is 「立即绑定」 on a system dialog and 「这就绑上」 in a chatty app — and **several candidates**
 * so the first idea is not the only one. Both live here rather than in the prompt, because the list has
 * to be the same everywhere it is offered: the web dialog, the REST endpoint and the MCP tool.
 *
 * The styles are a fixed vocabulary on purpose. A free-text style is supported (`custom:…`) because no
 * list survives contact with a real product, but a named style is what makes "简短" mean the same thing
 * in every session — and an unknown name is refused with the list rather than quietly ignored.
 */
import { placeholderSignature } from './placeholders';

export const TRANSLATION_STYLES = [
  {
    id: 'default',
    label: '默认',
    hint: '按原文的语气和长度',
    prompt: '',
  },
  {
    id: 'concise',
    label: '简短',
    hint: '能用两个字就不写三个，但不丢信息',
    prompt:
      'Keep every option as short as the target language allows: the fewest words that keep the meaning. ' +
      'Never drop a placeholder, a number, or a clause that changes what a button or a dialog does.',
  },
  {
    id: 'playful',
    label: '幽默',
    hint: '轻松、有梗，但不轻浮',
    prompt:
      'Warm and a little playful — the way a friendly product talks to a person. No sarcasm, no joke at the ' +
      "user's expense, nothing that would read as unprofessional in an error or a system dialog.",
  },
  {
    id: 'formal',
    label: '正式',
    hint: '书面、克制，像正式通知',
    prompt: 'Formal and restrained: the written register a bank or an official notice would use.',
  },
] as const;

export type TranslationStyleId = (typeof TRANSLATION_STYLES)[number]['id'];

/** A style the caller typed themselves: `custom:偏口语、带一点催促感`. */
export const CUSTOM_STYLE_PREFIX = 'custom:';

/** How much free text a custom style may carry — enough for an instruction, not for a second prompt. */
export const CUSTOM_STYLE_MAX = 200;

/** Below this the caller cannot choose, which is the whole point of offering options. */
export const MIN_TRANSLATION_OPTIONS = 3;
export const MAX_TRANSLATION_OPTIONS = 5;

export interface ResolvedTranslationStyle {
  /** The id the caller sent — `concise`, or `custom:…` as given. */
  id: string;
  /** What the choice is called in a UI. */
  label: string;
  /** The sentence appended to the prompt, or '' for the default register. */
  instruction: string;
}

/**
 * Validate a style request, or say it is not one this platform has.
 *
 * `null` means "not a style I know" rather than an exception, because the *list* is what makes the
 * refusal useful and only the caller holds it: the API answers with the accepted ids, the MCP tool
 * names them in its description.
 */
export function resolveTranslationStyle(requested: string | null | undefined): ResolvedTranslationStyle | null {
  if (requested === undefined || requested === null || requested.trim() === '') {
    const fallback = TRANSLATION_STYLES[0]!;
    return { id: fallback.id, label: fallback.label, instruction: fallback.prompt };
  }
  const value = requested.trim();
  const named = TRANSLATION_STYLES.find((style) => style.id === value);
  if (named) return { id: named.id, label: named.label, instruction: named.prompt };
  if (!value.startsWith(CUSTOM_STYLE_PREFIX)) return null;
  // One line, trimmed, capped: the text is pasted into a prompt, so a paragraph of instructions is
  // both a different request and a way to talk to the model from inside a form field.
  const custom = value.slice(CUSTOM_STYLE_PREFIX.length).replace(/\s+/g, ' ').trim().slice(0, CUSTOM_STYLE_MAX);
  if (!custom) return null;
  return { id: value, label: '自定义', instruction: custom };
}

/** The ids a caller may send, for a refusal that can be acted on. */
export function translationStyleIds(): string[] {
  return [...TRANSLATION_STYLES.map((style) => style.id), `${CUSTOM_STYLE_PREFIX}<说明>`];
}

/** Strip what a model wraps an answer in when it is being helpful: fences, bullets, numbering, quotes. */
function cleanCandidate(line: string): string {
  let text = line.trim();
  text = text.replace(/^```[a-z]*\s*/i, '').replace(/```$/i, '').trim();
  text = text.replace(/^(?:[-*•·]|\d+[.)、])\s+/, '').trim();
  const quoted = /^(["'「『])([\s\S]*)(["'」』])$/.exec(text);
  if (quoted) text = quoted[2]!.trim();
  return text;
}

/**
 * The candidate lines out of whatever the model answered.
 *
 * JSON first — an array of strings, or of objects carrying `text`/`translation` — because that is what
 * the prompt asks for. The line-based path is the safety net for a model that answers in prose, and it
 * drops a leading "下面是三个选项：" line, which is the one preamble shape that would otherwise be read
 * as a candidate.
 */
function candidateLines(raw: string): string[] {
  const text = raw.slice(0, 20_000);
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => {
            if (typeof item === 'string') return cleanCandidate(item);
            if (item && typeof item === 'object') {
              const record = item as Record<string, unknown>;
              for (const field of ['text', 'translation', 'value', 'option']) {
                if (typeof record[field] === 'string') return cleanCandidate(record[field] as string);
              }
            }
            return '';
          })
          .filter(Boolean);
      }
    } catch {
      // Not JSON after all — the lines below are still worth reading.
    }
  }
  const lines = text
    .split(/\r?\n/)
    .map(cleanCandidate)
    .filter((line) => /\p{L}/u.test(line));
  // A first line that announces the list is a label, not a translation.
  if (lines.length > 1 && /[:：]$/.test(lines[0]!)) lines.shift();
  return lines;
}

/**
 * The options a caller can choose from: cleaned, distinct, and only those that keep the source's
 * placeholders.
 *
 * The placeholder filter is the same rule the review workflow enforces, applied earlier: a variant that
 * loses `%s` is not a translation with a different register, it is a crash waiting for the person who
 * picks it. Dropping it here is why the prompt asks for more than the minimum — `expected + 1` in the
 * domain — so a dropped variant does not leave the caller with two.
 */
export function parseTranslationOptions(
  raw: string,
  expected: number,
  source?: string | null,
): string[] {
  const limit = Math.max(1, Math.min(expected, MAX_TRANSLATION_OPTIONS));
  const sourceSignature = source ? placeholderSignature(source) : null;
  const seen = new Set<string>();
  const options: string[] = [];
  for (const line of candidateLines(raw)) {
    const text = line.trim();
    if (!text || seen.has(text)) continue;
    if (sourceSignature !== null && placeholderSignature(text) !== sourceSignature) continue;
    seen.add(text);
    options.push(text);
    if (options.length >= limit) break;
  }
  return options;
}

/**
 * What the model is asked, once.
 *
 * One call for all of the options, not one per option: the point of offering three is to see the range
 * in one place, and three round trips to an agent runtime cost three times as much for a worse spread
 * (each call sees only its own idea).
 */
/** Default editable user-prompt template shown in AI 翻译配置. */
export const DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE = `Source ({{sourceLocale}}) -> Target ({{targetLocale}})
{{memory}}
{{glossary}}
{{bilingual}}

The string to translate:
{{text}}`;

export interface TranslationUserPromptInput {
  text: string;
  sourceLocale: string;
  targetLocale: string;
  count: number;
  style?: ResolvedTranslationStyle | null;
  glossary?: string;
  conditions?: readonly string[];
  memory?: readonly string[];
  bilingual?: BilingualReference | null;
}

/**
 * Render an editable user-prompt template with per-request values.
 *
 * Unknown placeholders are left untouched so a typo is visible in the preview instead of silently
 * deleting the variable; empty sections disappear so the default template matches the built-in prompt.
 */
export function renderTranslationUserPrompt(template: string, input: TranslationUserPromptInput): string {
  const memory = input.memory?.length
    ? `Translation memory (previously approved; prefer this wording when it fits):\n${input.memory.join('\n')}`
    : '';
  const glossary = input.glossary ? `Glossary:\n${input.glossary}` : '';
  const bilingual = input.bilingual
    ? `Bilingual reference (Chinese / English):\nChinese: ${input.bilingual.chinese}\nEnglish: ${input.bilingual.english}`
    : '';
  const conditions = input.conditions?.length ? `Requirements: ${input.conditions.join(' ')}` : '';
  const style = input.style?.instruction ? `Style: ${input.style.instruction}` : '';
  const values: Record<string, string> = {
    sourceLocale: input.sourceLocale,
    targetLocale: input.targetLocale,
    text: input.text,
    count: String(input.count),
    memory,
    glossary,
    bilingual,
    conditions,
    style,
  };
  return template
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => (key in values ? values[key]! : match))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The editable Chinese and English pair used as parallel references for other target languages. */
export interface BilingualReference {
  chinese: string;
  english: string;
}

export function translationOptionsPrompt(input: {
  text: string;
  sourceLocale: string;
  targetLocale: string;
  count: number;
  style: ResolvedTranslationStyle;
  glossary: string;
  /**
   * The project's fixed conditions for the control categories this string appears on (see
   * `categoryConditionLines`). Pasted after the style: the style says how this run should read,
   * the conditions say what this kind of control requires — both bind the model.
   */
  conditions?: readonly string[];
  /**
   * Previously approved translations of the same source, as `source => target` lines from the
   * organisation's translation memory. Offered as reference: the model should prefer the wording
   * when it still fits, not copy blindly (context or product version can differ).
   */
  memory?: readonly string[];
  /** Chinese and English pair as parallel references when translating into another language. */
  bilingual?: BilingualReference | null;
  /** Optional project-level template overriding the default user prompt. */
  userPromptTemplate?: string | null;
}): { system: string; user: string } {
  const system =
    'You are a professional software localisation engine. ' +
    `Return exactly ${input.count} candidate translations as a JSON array of strings, and nothing else — ` +
    'no prose, no numbering, no markdown fences. ' +
    'Every candidate must preserve every placeholder and markup token exactly as it appears in the source ' +
    '(%s, %1$s, {name}, {{name}}, <b>…</b>), and no candidate may repeat another. ' +
    'Candidates should differ in wording, not in meaning.' +
    (input.bilingual
      ? ' Use both the Chinese and English reference texts as the basis for the translation; keep their shared meaning and prefer the glossary terminology when they differ in wording.'
      : '') +
    (input.style.instruction ? ` Style: ${input.style.instruction}` : '') +
    (input.conditions?.length ? ` Requirements: ${input.conditions.join(' ')}` : '');
  const user = input.userPromptTemplate?.trim()
    ? renderTranslationUserPrompt(input.userPromptTemplate, input)
    : `Source (${input.sourceLocale}) -> Target (${input.targetLocale})\n` +
      (input.memory?.length
        ? `Translation memory (previously approved; prefer this wording when it fits):\n${input.memory.join('\n')}\n`
        : '') +
      (input.glossary ? `Glossary:\n${input.glossary}\n` : '') +
      (input.bilingual
        ? `Bilingual reference (Chinese / English):\nChinese: ${input.bilingual.chinese}\nEnglish: ${input.bilingual.english}\n`
        : '') +
      `\nThe string to translate:\n${input.text}`;
  return { system, user };
}

export interface TranslationBatchPromptItem {
  /** Stable id the model must echo as the JSON object key (for example `item-1`). */
  id: string;
  key?: string;
  sourceLocale: string;
  targetLocale: string;
  source: string;
  count: number;
  glossary?: string;
  conditions?: readonly string[];
  memory?: readonly string[];
  /** Present when this item is being translated into a language other than Chinese/English. */
  bilingual?: BilingualReference | null;
}

/**
 * One model call for many strings, each with its own locale, requirements, memory and glossary.
 *
 * The pending-translation queue used to call the model once per selected key. Everything in one
 * prompt keeps the model cost proportional to the batch rather than the number of rows, while the
 * item-scoped fields keep one string's rule or memory from bleeding into its neighbours.
 */
export function translationBatchPrompt(input: {
  style: ResolvedTranslationStyle;
  items: readonly TranslationBatchPromptItem[];
  /** Optional project-level user prompt template rendered per item as `userPrompt`. */
  userPromptTemplate?: string | null;
}): { system: string; user: string } {
  const hasBilingual = input.items.some((item) => Boolean(item.bilingual?.chinese && item.bilingual?.english));
  const system =
    'You are a professional software localisation engine. ' +
    'Translate every item in the JSON array below and return one JSON object mapping each item id to an array of exactly the requested number of candidate translations. ' +
    'Return JSON only — no prose, no numbering, no markdown fences. ' +
    "Apply each item's own sourceLocale, targetLocale, requirements, memory and glossary only to that item. " +
    (hasBilingual
      ? 'For any item with both chineseReference and englishReference, use both the Chinese and English references as the basis for that translation, keep their shared meaning and prefer the glossary terminology. '
      : '') +
    'Every candidate must preserve every placeholder and markup token exactly as it appears in that item\'s source ' +
    '(%s, %1$s, {name}, {{name}}, <b>…</b>), and no candidate for one item may repeat another. ' +
    'Candidates for an item should differ in wording, not in meaning.' +
    (input.userPromptTemplate?.trim()
      ? ' Follow each item\'s userPrompt field when present, while still returning the required JSON object. '
      : '') +
    (input.style.instruction ? ` Style: ${input.style.instruction}` : '');
  const items = input.items.map((item) => ({
    id: item.id,
    ...(item.key ? { key: item.key } : {}),
    sourceLocale: item.sourceLocale,
    targetLocale: item.targetLocale,
    count: item.count,
    source: item.source,
    ...(item.conditions?.length ? { requirements: item.conditions } : {}),
    ...(item.memory?.length ? { memory: item.memory } : {}),
    ...(item.glossary ? { glossary: item.glossary } : {}),
    ...(item.bilingual?.chinese && item.bilingual?.english
      ? { chineseReference: item.bilingual.chinese, englishReference: item.bilingual.english }
      : {}),
    ...(input.userPromptTemplate?.trim()
      ? {
          userPrompt: renderTranslationUserPrompt(input.userPromptTemplate, {
            text: item.source,
            sourceLocale: item.sourceLocale,
            targetLocale: item.targetLocale,
            count: item.count,
            style: input.style,
            glossary: item.glossary,
            conditions: item.conditions,
            memory: item.memory,
            bilingual: item.bilingual,
          }),
        }
      : {}),
  }));
  const user = `Items:\n${JSON.stringify(items, null, 2)}\n\nReturn one JSON object: {"<id>": ["candidate 1", "candidate 2", "candidate 3"], ...}`;
  return { system, user };
}

/** Read the JSON object a batch prompt asks for, filtering each item's candidates like the single call. */
export function parseTranslationBatch(
  raw: string,
  items: readonly { id: string; count: number; text: string }[],
): Record<string, string[]> {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const result: Record<string, string[]> = {};
  for (const item of items) {
    const value = record[item.id];
    if (!Array.isArray(value)) continue;
    const options = parseTranslationOptions(JSON.stringify(value), item.count, item.text);
    if (options.length) result[item.id] = options;
  }
  return result;
}

/** The follow-up when the first answer came back short: name what was already given. */
export function translationTopUpPrompt(input: {
  text: string;
  sourceLocale: string;
  targetLocale: string;
  count: number;
  style: ResolvedTranslationStyle;
  glossary: string;
  conditions?: readonly string[];
  memory?: readonly string[];
  bilingual?: BilingualReference | null;
  userPromptTemplate?: string | null;
  already: readonly string[];
}): { system: string; user: string } {
  const { system, user } = translationOptionsPrompt(input);
  return {
    system,
    user:
      `${user}\n\nAlready offered (do not repeat):\n` +
      input.already.map((option) => `- ${option}`).join('\n'),
  };
}
