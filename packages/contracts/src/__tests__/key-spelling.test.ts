import { describe, expect, it } from 'vitest';
import { spellingNote, spellingNotes, spellingVariants, spellingVariantsOf, visibleKey } from '../key-spelling';

/**
 * One key, two spellings.
 *
 * The field report this answers: a project's keys hold a line break as the *two characters* `\` and `n`
 * — a `.strings` file writes `\n`, and one import left the escape as written — while the platform's own
 * guide taught callers to write a real line break in `data-key`. The caller that followed the guide got
 * `MISSING_KEYS` naming the key it had just written, with nothing to compare it against, and found the
 * answer by probing the key list one guess at a time.
 *
 * So the tests are about both halves: which other spellings are worth looking up, and what to say when
 * one of them turns out to be held.
 */
const RAW = '期待你在院制课顺利结课\n学有所得，提升绩效！'; // one real line break
const ESCAPED = '期待你在院制课顺利结课\\n学有所得，提升绩效！'; // `\` + `n`, two characters

describe('spellingVariants', () => {
  it('gives the other spelling of a key that carries a real line break', () => {
    expect(spellingVariants(RAW)).toEqual([ESCAPED]);
  });

  it('gives the other spelling of a key that carries the escape as written', () => {
    // Two candidates, not one: the escape contains a backslash, so the over-escaped spelling is also a
    // spelling of this key. The line break is tried first (see `ESCAPE_FORMS`), which is the one that
    // bites in practice.
    expect(spellingVariants(ESCAPED)).toEqual([RAW, '期待你在院制课顺利结课\\\\n学有所得，提升绩效！']);
    expect(spellingVariants(ESCAPED)[0]).toBe(RAW);
  });

  it('flips one kind at a time, so a key with two escapes gets two candidates', () => {
    // Four would be the cross product. Two is the question worth asking: "do you hold this key with the
    // line break spelled the other way" — a caller that got two escapes wrong is not a guess worth making.
    expect(spellingVariants('a\tb\nc').sort()).toEqual(['a\tb\\nc', 'a\\tb\nc'].sort());
  });

  it('says nothing about a key with no escape in it', () => {
    expect(spellingVariants('checkout.pay')).toEqual([]);
    expect(spellingVariants('')).toEqual([]);
  });

  it('never returns the key itself back', () => {
    // `\n` contains a backslash, so the backslash form is also present; the round trip must not add one.
    for (const key of [RAW, ESCAPED, 'a"b', 'a\\"b', 'a\\\\b', 'a\\b']) {
      expect(spellingVariants(key)).not.toContain(key);
    }
  });

  it('lists the variants of many keys without repeating them, and without the keys themselves', () => {
    expect(spellingVariantsOf(['checkout.pay'])).toEqual([]);
    expect(spellingVariantsOf([RAW])).toEqual([ESCAPED]);
    expect(spellingVariantsOf(['a\nb', 'c\nd'])).toEqual(['a\\nb', 'c\\nd']);
  });
});

describe('spellingNote', () => {
  it('names the difference and which side is which, in both directions', () => {
    const written = spellingNote(RAW, ESCAPED)!;
    expect(written.difference).toBe('平台侧是「\\n」两个字符，你写的是真换行');
    expect(written.reported).toBe(RAW);
    expect(written.existing).toBe(ESCAPED);

    const other = spellingNote(ESCAPED, RAW)!;
    expect(other.difference).toBe('平台侧是真换行，你写的是「\\n」两个字符');
  });

  it('says nothing when the two are the same key, or are not the same key at all', () => {
    expect(spellingNote(RAW, RAW)).toBeNull();
    expect(spellingNote('checkout.pay', 'checkout.refund')).toBeNull();
    // Close enough to look similar, and not a spelling of each other: the note may only describe keys
    // that differ in one escape, never two keys that a human might think look alike.
    expect(spellingNote('第一行\n第二行', '第一行\n第三行')).toBeNull();
  });

  it('describes the other escape kinds the same way', () => {
    expect(spellingNote('a\tb', 'a\\tb')!.difference).toBe('平台侧是「\\t」两个字符，你写的是真制表符');
    expect(spellingNote('说"你好"', '说\\"你好\\"')!.difference).toBe(
      '平台侧是「\\"」两个字符，你写的是真双引号',
    );
  });

  it('matches a reported key against the held keys one by one', () => {
    const notes = spellingNotes([RAW, 'checkout.pay'], [ESCAPED, 'checkout.pay']);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.existing).toBe(ESCAPED);
    expect(spellingNotes([RAW], ['nothing.like.it'])).toEqual([]);
  });
});

describe('visibleKey', () => {
  it('prints the two spellings differently, which a terminal otherwise will not', () => {
    expect(visibleKey(RAW)).toBe('期待你在院制课顺利结课⏎学有所得，提升绩效！');
    expect(visibleKey(ESCAPED)).toBe('期待你在院制课顺利结课\\n学有所得，提升绩效！');
    expect(visibleKey(RAW)).not.toBe(visibleKey(ESCAPED));
  });

  it('leaves an ordinary key alone', () => {
    expect(visibleKey('checkout.pay')).toBe('checkout.pay');
  });
});
