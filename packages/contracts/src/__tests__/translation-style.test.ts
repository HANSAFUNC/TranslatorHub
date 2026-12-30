import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE,
  parseTranslationBatch,
  parseTranslationOptions,
  renderTranslationUserPrompt,
  resolveTranslationStyle,
  translationBatchPrompt,
  translationOptionsPrompt,
  translationStyleIds,
} from '../translation-style';

/**
 * The register a translation is asked for, and the options it comes back as.
 *
 * Both halves are contracts rather than prompt wording. A style is a fixed vocabulary (`简短`, `幽默`,
 * `正式`, or `custom:…`), so "简短" means the same thing in every session and an unknown name is refused
 * with the list rather than silently ignored. The options are parsed here rather than in the provider
 * because the same answer has to survive a model that returns JSON and one that returns a numbered list,
 * and because a candidate that loses a placeholder must not reach the person choosing.
 */
describe('resolveTranslationStyle', () => {
  it('resolves a named style to the sentence the prompt gets', () => {
    const concise = resolveTranslationStyle('concise')!;
    expect(concise.label).toBe('简短');
    expect(concise.instruction).toContain('as short as');
    const defaultStyle = resolveTranslationStyle(undefined)!;
    expect(defaultStyle.id).toBe('default');
    expect(defaultStyle.instruction).toBe('');
  });

  it('takes a custom style as one capped line', () => {
    const custom = resolveTranslationStyle('custom:  偏口语，带一点催促感  ')!;
    expect(custom.label).toBe('自定义');
    expect(custom.instruction).toBe('偏口语，带一点催促感');
    // Newlines collapse: the field is one instruction, not a second prompt.
    expect(resolveTranslationStyle('custom:第一行\n第二行')!.instruction).toBe('第一行 第二行');
    expect(resolveTranslationStyle(`custom:${'长'.repeat(300)}`)!.instruction.length).toBe(200);
  });

  it('refuses an unknown name and an empty custom style, and says what is accepted', () => {
    expect(resolveTranslationStyle('poetic')).toBeNull();
    expect(resolveTranslationStyle('custom:   ')).toBeNull();
    expect(translationStyleIds()).toEqual(['default', 'concise', 'playful', 'formal', 'custom:<说明>']);
  });
});

describe('parseTranslationOptions', () => {
  it('reads the JSON array the prompt asks for', () => {
    expect(parseTranslationOptions('["Start learning", "Begin learning", "Go learn"]', 3)).toEqual([
      'Start learning',
      'Begin learning',
      'Go learn',
    ]);
  });

  it('reads objects, and an object that carries the array', () => {
    expect(parseTranslationOptions('[{"text":"A"},{"translation":"B"}]', 3)).toEqual(['A', 'B']);
  });

  it('falls back to a numbered or bulleted list, and drops the line that announces it', () => {
    const raw = 'Here are three options:\n1. Start learning\n2. Begin now\n- Go learn';
    expect(parseTranslationOptions(raw, 3)).toEqual(['Start learning', 'Begin now', 'Go learn']);
  });

  it('strips fences and whole-string quotes, and drops repeats', () => {
    // A model asked for JSON sometimes quotes each candidate as well, or uses 「」 because the source
    // is Chinese; both wrap the whole string and neither belongs in the value a translator adopts.
    const raw = '```json\n["「去学习」", "去学习", "「开始学习」"]\n```';
    expect(parseTranslationOptions(raw, 3)).toEqual(['去学习', '开始学习']);
  });

  it('drops a candidate that loses a placeholder, because it is a crash, not a register', () => {
    const options = parseTranslationOptions(
      '["Your cart has %d items", "Cart: several items", "You have %d things"]',
      3,
      '购物车里有 %d 件商品',
    );
    expect(options).toEqual(['Your cart has %d items', 'You have %d things']);
  });

  it('keeps no more than asked, and never more than the cap', () => {
    const many = JSON.stringify(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(parseTranslationOptions(many, 3)).toHaveLength(3);
    expect(parseTranslationOptions(many, 99)).toHaveLength(5);
  });

  it('returns nothing for an answer with no candidates in it', () => {
    expect(parseTranslationOptions('', 3)).toEqual([]);
    expect(parseTranslationOptions('   \n\n  ', 3)).toEqual([]);
  });
});

describe('translationOptionsPrompt', () => {
  it('asks for exactly the number wanted, as JSON, placeholders intact, with the style', () => {
    const style = resolveTranslationStyle('playful')!;
    const { system, user } = translationOptionsPrompt({
      text: '去学习',
      sourceLocale: 'zh-CN',
      targetLocale: 'en-US',
      count: 3,
      style,
      glossary: '院制课 => academy course',
    });
    expect(system).toContain('exactly 3 candidate translations');
    expect(system).toContain('JSON array');
    expect(system).toContain('playful');
    expect(system).toContain('placeholder');
    expect(user).toContain('zh-CN');
    expect(user).toContain('院制课 => academy course');
    expect(user).toContain('去学习');
  });

  it('puts translation-memory references in the user message', () => {
    const { user } = translationOptionsPrompt({
      text: 'Checkout',
      sourceLocale: 'en-US',
      targetLocale: 'ja-JP',
      count: 3,
      style: resolveTranslationStyle('default')!,
      glossary: '',
      memory: ['Checkout => お会計'],
    });
    expect(user).toContain('Translation memory');
    expect(user).toContain('Checkout => お会計');
  });

  it('renders an editable user prompt template with per-request values', () => {
    const rendered = renderTranslationUserPrompt(
      'Target {{targetLocale}} / {{sourceLocale}}\n{{glossary}}\n{{bilingual}}\nText: {{text}}\nStyle: {{style}}',
      {
        text: '确定',
        sourceLocale: 'zh-CN',
        targetLocale: 'ja-JP',
        count: 3,
        style: resolveTranslationStyle('concise')!,
        glossary: '确定 => OK',
        bilingual: { chinese: '确定', english: 'Confirm' },
      },
    );
    expect(rendered).toContain('Target ja-JP / zh-CN');
    expect(rendered).toContain('Glossary:\n确定 => OK');
    expect(rendered).toContain('Chinese: 确定');
    expect(rendered).toContain('English: Confirm');
    expect(rendered).toContain('Text: 确定');
    expect(rendered).toContain('Style:');
  });

  it('uses a custom userPromptTemplate instead of the default user message', () => {
    const { user } = translationOptionsPrompt({
      text: '确定',
      sourceLocale: 'zh-CN',
      targetLocale: 'ja-JP',
      count: 3,
      style: resolveTranslationStyle('default')!,
      glossary: '',
      userPromptTemplate: 'CUSTOM {{text}} -> {{targetLocale}}',
    });
    expect(user).toBe('CUSTOM 确定 -> ja-JP');
    expect(DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE).toContain('{{text}}');
  });

  it('puts Chinese and English references into the prompt for other target languages', () => {
    const { system, user } = translationOptionsPrompt({
      text: '立即支付',
      sourceLocale: 'zh-CN',
      targetLocale: 'ja-JP',
      count: 3,
      style: resolveTranslationStyle('default')!,
      glossary: '',
      bilingual: { chinese: '立即支付', english: 'Pay now' },
    });
    expect(system).toContain('Chinese and English reference');
    expect(user).toContain('Chinese: 立即支付');
    expect(user).toContain('English: Pay now');
  });

  it('includes the project\'s fixed control conditions alongside the style', () => {
    const { system } = translationOptionsPrompt({
      text: '去学习',
      sourceLocale: 'zh-CN',
      targetLocale: 'en-US',
      count: 3,
      style: resolveTranslationStyle('default')!,
      glossary: '',
      conditions: ['For button (按钮) controls: 不超过 8 个字'],
    });
    expect(system).toContain('Requirements: For button (按钮) controls: 不超过 8 个字');
  });
});

describe('translationBatchPrompt and parseTranslationBatch', () => {
  it('keeps every item\'s own source, locale, requirements, memory and glossary in one prompt', () => {
    const { system, user } = translationBatchPrompt({
      style: resolveTranslationStyle('default')!,
      items: [
        {
          id: 'item-1',
          key: 'pay',
          sourceLocale: 'zh-CN',
          targetLocale: 'en-US',
          source: '确定',
          count: 3,
          conditions: ['For button (按钮) controls: 不超过 8 个字'],
        },
        {
          id: 'item-2',
          key: 'cancel',
          sourceLocale: 'zh-CN',
          targetLocale: 'ja-JP',
          source: '取消',
          count: 3,
          memory: ['取消 => キャンセル'],
          glossary: '确定 => Confirm',
        },
      ],
    });
    expect(system).toContain('JSON object');
    expect(system).toContain('no candidate for one item may repeat another');
    expect(user).toContain('item-1');
    expect(user).toContain('item-2');
    expect(user).toContain('不超过 8 个字');
    expect(user).toContain('キャンセル');
    expect(user).toContain('确定 => Confirm');
  });

  it('passes chineseReference and englishReference for an item into the batch prompt', () => {
    const { system, user } = translationBatchPrompt({
      style: resolveTranslationStyle('default')!,
      items: [
        {
          id: 'item-1',
          sourceLocale: 'zh-CN',
          targetLocale: 'ja-JP',
          source: '立即支付',
          count: 3,
          bilingual: { chinese: '立即支付', english: 'Pay now' },
        },
      ],
    });
    expect(system).toContain('chineseReference and englishReference');
    expect(user).toContain('chineseReference');
    expect(user).toContain('Pay now');
  });

  it('renders the project userPromptTemplate per item in batch mode', () => {
    const { system, user } = translationBatchPrompt({
      style: resolveTranslationStyle('default')!,
      userPromptTemplate: 'CUSTOM {{targetLocale}}: {{text}}',
      items: [
        {
          id: 'item-1',
          sourceLocale: 'zh-CN',
          targetLocale: 'ja-JP',
          source: '立即支付',
          count: 3,
        },
      ],
    });
    expect(system).toContain("userPrompt");
    expect(user).toContain('CUSTOM ja-JP: 立即支付');
  });

  it('reads the JSON map, filters placeholders per item and ignores missing ids', () => {
    const items = [
      { id: 'item-1', count: 3, text: '购物车里有 %d 件商品' },
      { id: 'item-2', count: 3, text: '确定' },
    ];
    const raw = '\u0060\u0060\u0060json\n{"item-1":["%d items","no placeholder","%d things in cart"],"item-3":["x"]}\n\u0060\u0060\u0060';
    expect(parseTranslationBatch(raw, items)).toEqual({ 'item-1': ['%d items', '%d things in cart'] });
    expect(parseTranslationBatch('not json', items)).toEqual({});
  });
});
