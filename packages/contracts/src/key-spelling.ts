/**
 * The same key, written two ways.
 *
 * A key's identity on the platform is its exact characters — `data-key` is read as written, matched
 * byte for byte — but the *language* a key travels through has escapes, and one key reaches the
 * platform spelled differently depending on the road it took. A `.strings` file writes a line break as
 * `\n`: two characters that a reader must resolve into one. A JSON export writes it as `\n` as well,
 * where the same two characters *are* one by the time anything has parsed the file. And a page written
 * by hand, or scraped, often carries the backslash straight through into the attribute.
 *
 * So `第一行⏎第二行` and `第一行\n第二行` are the same key to a reader and two different keys to the
 * platform — and the caller that guessed wrong gets `MISSING_KEYS` naming the key it wrote, with nothing
 * to compare against. The report from the field: 「只能靠"报 MISSING_KEYS → 猜 → 重传"试出来」.
 *
 * This module is the comparison, not the decision: it says which other spellings of a key exist
 * (`spellingVariants`, what to look up) and how two spellings differ in words (`spellingNote`, what to
 * say). The platform never rewrites a caller's key — it cannot know which of the two the app looks up —
 * so the fix is always to tell the caller what it holds.
 */

/**
 * One character that has a written-out form, and the names of both.
 *
 * The names are what a reader needs to hear: "真换行" and "字面的 `\`+`n` 两个字符" are different keys,
 * and no amount of quoting the key makes that legible — a line break inside a quoted key looks like a
 * space in every terminal, and a backslash-n looks like the escape it is not.
 */
const ESCAPE_FORMS: { raw: string; escaped: string; rawName: string; escapedName: string }[] = [
  { raw: '\n', escaped: '\\n', rawName: '真换行', escapedName: '「\\n」两个字符' },
  { raw: '\t', escaped: '\\t', rawName: '真制表符', escapedName: '「\\t」两个字符' },
  { raw: '\r', escaped: '\\r', rawName: '真回车', escapedName: '「\\r」两个字符' },
  { raw: '"', escaped: '\\"', rawName: '真双引号', escapedName: '「\\"」两个字符' },
  { raw: "'", escaped: "\\'", rawName: '真单引号', escapedName: "「\\'」两个字符" },
  { raw: '\\', escaped: '\\\\', rawName: '一个反斜杠', escapedName: '两个反斜杠' },
];

/**
 * The same key with one of its escapes written the other way, for each kind it carries.
 *
 * One kind at a time, deliberately: a key that two kinds could be flipped in has two variants here, not
 * four, because the useful question is "do you hold this key with the line break spelled the other
 * way", and a caller that got *two* things wrong is a caller the report is not going to guess right
 * anyway. A key that carries the escape as written (`\` + `n`) also carries a backslash, so it gets the
 * doubled-backslash spelling too — over-escaping is a real way for a key to arrive, and it is one flip
 * away. The key itself is never in the list.
 */
export function spellingVariants(key: string): string[] {
  const variants = new Set<string>();
  for (const form of ESCAPE_FORMS) {
    variants.add(flip(key, form.raw, form.escaped));
    variants.add(flip(key, form.escaped, form.raw));
  }
  variants.delete(key);
  return [...variants];
}

/** Every `from` in `text` replaced by `to` — a literal replacement, not a pattern. */
function flip(text: string, from: string, to: string): string {
  return text.split(from).join(to);
}

/** Every variant of every key, deduplicated — the list to look up when a caller's key was not found. */
export function spellingVariantsOf(keys: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const key of keys) for (const variant of spellingVariants(key)) variants.add(variant);
  for (const key of keys) variants.delete(key);
  return [...variants];
}

/**
 * A key a reader can compare against another, with the characters that caused the confusion made
 * visible.
 *
 * `⏎` is a real line break; `\` is a real backslash. Both are one character wide, so two keys that a
 * terminal would print identically print differently here.
 */
export function visibleKey(key: string): string {
  return key.replace(/\n/g, '⏎').replace(/\r/g, '⏎').replace(/\t/g, '⇥');
}

export interface KeySpellingNote {
  /** What the caller wrote. */
  reported: string;
  /** The key the platform holds, which is the same but for one escape. */
  existing: string;
  /**
   * Which way round the difference is, in words: 「平台侧是真换行，你写的是字面的 \`\\\`+\`n\` 两个字符」.
   *
   * Direction matters more than the difference: the caller needs to know what to *write*, and the two
   * sentences it can produce are the two answers.
   */
  difference: string;
}

/**
 * The note for a key the caller wrote and a key the platform holds, when the two differ only in how one
 * escape is written, or null when they are the same key or not the same key at all.
 *
 * The kind is found by *doing* the flip, not by counting characters: the escaped form of a quote
 * (`\"`) contains the raw one, so counting raw quotes cannot tell the two apart, while "applying this
 * one rewrite turns what the caller wrote into what the platform holds" cannot be wrong — and is the
 * same rewrite `spellingVariants` uses to find candidates, so the two can never disagree.
 */
export function spellingNote(reported: string, existing: string): KeySpellingNote | null {
  if (reported === existing) return null;
  for (const form of ESCAPE_FORMS) {
    if (flip(reported, form.raw, form.escaped) === existing) {
      return { reported, existing, difference: `平台侧是${form.escapedName}，你写的是${form.rawName}` };
    }
    if (flip(reported, form.escaped, form.raw) === existing) {
      return { reported, existing, difference: `平台侧是${form.rawName}，你写的是${form.escapedName}` };
    }
  }
  return null;
}

/** The notes for a set of reported keys against the keys the platform holds, matched by variant. */
export function spellingNotes(reported: readonly string[], existing: readonly string[]): KeySpellingNote[] {
  const held = new Set(existing);
  const notes: KeySpellingNote[] = [];
  for (const key of reported) {
    for (const variant of spellingVariants(key)) {
      if (!held.has(variant)) continue;
      const note = spellingNote(key, variant);
      if (note) notes.push(note);
      break;
    }
  }
  return notes;
}
