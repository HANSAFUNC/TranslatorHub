import { describe, expect, it } from 'vitest';
import {
  AI_CONDITION_MAX,
  AI_KEY_RULE_MAX,
  aiPolicySchema,
  categoryConditionLines,
  keyRuleConditionLine,
  normalizeAiPolicy,
  parseAiPolicy,
} from '../ai-policy';

/**
 * The project's standing AI conditions, one per control category.
 *
 * The conditions are a setting: written once, applied to every AI translation of copy on that kind
 * of control. What has to hold is that an unknown category or an over-long condition is refused
 * where it is saved (a typo must not sit on the project looking configured), and that a prompt gets
 * the conditions for exactly the categories a string sits on, in a stable order.
 */
describe('aiPolicySchema', () => {
  it('accepts a condition per known control category', () => {
    const parsed = aiPolicySchema.parse({
      categoryConditions: { button: '不超过 8 个字，动词开头', title: '名词短语' },
    });
    expect(parsed.categoryConditions).toEqual({ button: '不超过 8 个字，动词开头', title: '名词短语' });
    expect(aiPolicySchema.parse({}).categoryConditions).toBeUndefined();
  });

  it('refuses an unknown category id and an over-long condition', () => {
    expect(aiPolicySchema.safeParse({ categoryConditions: { buttons: '短一点' } }).success).toBe(false);
    expect(aiPolicySchema.safeParse({ categoryConditions: { button: '长'.repeat(AI_CONDITION_MAX + 1) } }).success).toBe(false);
    expect(aiPolicySchema.safeParse({ categoryConditions: { button: '长'.repeat(AI_CONDITION_MAX) } }).success).toBe(true);
  });

  it('refuses an unknown top-level field rather than silently dropping it', () => {
    expect(aiPolicySchema.safeParse({ categories: { button: 'x' } }).success).toBe(false);
  });

  it('accepts translation and review model choices, nullable to clear, and rejects malformed ones', () => {
    const parsed = aiPolicySchema.parse({
      translationModel: { provider: 'gpt-61-sol', model: 'ctyun/glm-5.3-flash' },
      reviewModel: null,
    });
    expect(parsed.translationModel).toEqual({ provider: 'gpt-61-sol', model: 'ctyun/glm-5.3-flash' });
    expect(parsed.reviewModel).toBeNull();
    expect(aiPolicySchema.safeParse({ translationModel: { provider: 'x' } }).success).toBe(false);
    expect(aiPolicySchema.safeParse({ reviewModel: { provider: 'x', model: 'y', extra: 1 } }).success).toBe(false);
    expect(aiPolicySchema.safeParse({ reviewModel: { provider: '  ', model: 'y' } }).success).toBe(false);
  });
});

describe('normalise and read tolerantly', () => {
  it('collapses whitespace, drops empty conditions, and keeps only known categories', () => {
    expect(
      normalizeAiPolicy({
        categoryConditions: { button: '  短一点\n  不超过 8 个字  ', title: '   ', unknown: 'x' } as never,
      }),
    ).toEqual({ categoryConditions: { button: '短一点 不超过 8 个字' } });
    expect(normalizeAiPolicy({ categoryConditions: {} })).toEqual({});
    expect(normalizeAiPolicy(null)).toEqual({});
  });

  it('keeps model choices while normalising, dropping empty/invalid ones', () => {
    expect(
      normalizeAiPolicy({
        categoryConditions: { button: '短一点' },
        translationModel: { provider: ' gpt-61-sol ', model: ' ctyun/glm-5.3-flash ' },
        reviewModel: { provider: '', model: 'x' },
      } as never),
    ).toEqual({
      categoryConditions: { button: '短一点' },
      translationModel: { provider: 'gpt-61-sol', model: 'ctyun/glm-5.3-flash' },
    });
    expect(
      normalizeAiPolicy({
        translationModel: { provider: 'gpt-61-sol', model: 'ctyun/glm-5.3-flash' },
        reviewModel: null,
      }),
    ).toEqual({ translationModel: { provider: 'gpt-61-sol', model: 'ctyun/glm-5.3-flash' } });
  });

  it('reads junk stored on the row as no policy instead of throwing on read', () => {
    expect(parseAiPolicy(null)).toEqual({});
    expect(parseAiPolicy('not json')).toEqual({});
    expect(parseAiPolicy({ categoryConditions: { button: '按原文语气', bogus: 'x' } })).toEqual({
      categoryConditions: { button: '按原文语气' },
    });
    expect(parseAiPolicy({ categoryConditions: { button: '按原文语气' } })).toEqual({
      categoryConditions: { button: '按原文语气' },
    });
    expect(parseAiPolicy({ translationModel: 123, reviewModel: { provider: 'p', model: 'm' } })).toEqual({
      reviewModel: { provider: 'p', model: 'm' },
    });
  });
});

describe('aiPolicy userPrompt', () => {
  it('accepts a user prompt template and normalizes surrounding whitespace', () => {
    const parsed = aiPolicySchema.parse({
      userPrompt: '  Translate {{text}} to {{targetLocale}}  ',
    });
    expect(parsed.userPrompt).toBe('  Translate {{text}} to {{targetLocale}}  ');
    expect(normalizeAiPolicy(parsed).userPrompt).toBe('Translate {{text}} to {{targetLocale}}');
    expect(parseAiPolicy({ userPrompt: '  {{text}} please  ' }).userPrompt).toBe('{{text}} please');
  });

  it('refuses a user prompt without the {{text}} placeholder', () => {
    const result = aiPolicySchema.safeParse({ userPrompt: 'Please translate politely' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.some((issue) => issue.path.includes('userPrompt'))).toBe(true);
  });

  it('drops an empty user prompt and ignores a non-string stored value', () => {
    expect(normalizeAiPolicy({ userPrompt: '   ' }).userPrompt).toBeUndefined();
    expect(parseAiPolicy({ userPrompt: 42 }).userPrompt).toBeUndefined();
  });
});

describe('categoryConditionLines', () => {
  const policy = {
    categoryConditions: {
      title: '名词短语',
      button: '不超过 8 个字',
      badge: '单词或缩写',
      hint: '完整句子',
    },
  };

  it('returns only the configured conditions for the categories the string sits on, in taxonomy order', () => {
    expect(categoryConditionLines(policy, ['hint', 'button', 'label'])).toEqual([
      'For button (按钮) controls: 不超过 8 个字',
      'For hint (提示) controls: 完整句子',
    ]);
  });

  it('gives nothing for a category without a condition, a string with no category, or no policy', () => {
    expect(categoryConditionLines(policy, ['input', 'label'])).toEqual([]);
    expect(categoryConditionLines(policy, [])).toEqual([]);
    expect(categoryConditionLines(null, ['button'])).toEqual([]);
    expect(categoryConditionLines({}, ['button'])).toEqual([]);
  });
});

describe('keyRuleConditionLine', () => {
  it('names the string and collapses whitespace into one prompt-ready requirement', () => {
    expect(keyRuleConditionLine('checkout.pay', '  按钮文案不超过 8 个字\n  动词开头  ')).toBe(
      'For this string (checkout.pay): 按钮文案不超过 8 个字 动词开头',
    );
  });

  it('gives nothing for an empty rule and caps an over-long one', () => {
    expect(keyRuleConditionLine('checkout.pay', '   ')).toBeNull();
    expect(keyRuleConditionLine('checkout.pay', null)).toBeNull();
    const line = keyRuleConditionLine('checkout.pay', 'x'.repeat(AI_KEY_RULE_MAX + 20));
    expect(line).toBe(`For this string (checkout.pay): ${'x'.repeat(AI_KEY_RULE_MAX)}`);
  });
});
