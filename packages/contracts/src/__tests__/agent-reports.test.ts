import { describe, expect, it } from 'vitest';
import { fingerprintIssue, normalizeIssueTitle } from '../agent-reports';
import { platformSchema } from '../schemas';

describe('normalizeIssueTitle', () => {
  it('collapses the differences a second Agent will inevitably introduce', () => {
    const a = 'FRAME_OVERFLOW：坐标出框了';
    expect(normalizeIssueTitle('  FRAME_OVERFLOW：坐标出框了  ')).toBe(normalizeIssueTitle(a));
    expect(normalizeIssueTitle('FRAME_OVERFLOW：坐标出框了。')).toBe(normalizeIssueTitle(a));
    expect(normalizeIssueTitle('FRAME_OVERFLOW：坐标出框了！')).toBe(normalizeIssueTitle(a));
    expect(normalizeIssueTitle('FRAME_OVERFLOW：\n坐标出框了')).toBe(normalizeIssueTitle(a));
  });
});

describe('fingerprintIssue', () => {
  const base = { tool: 'upload_screen_mockup', kind: 'ui' as const, error_code: 'FRAME_OVERFLOW', title: '坐标出框了', screen: '隐私设置' };

  it('is stable for the same issue described two ways', () => {
    expect(fingerprintIssue(base)).toBe(fingerprintIssue({ ...base, title: ' 坐标出框了 ' }));
  });

  it('separates issues that differ in any of the fields that define them', () => {
    const prints = new Set([
      fingerprintIssue(base),
      fingerprintIssue({ ...base, tool: 'translate_entries' }),
      fingerprintIssue({ ...base, kind: 'omission' }),
      fingerprintIssue({ ...base, error_code: 'CANVAS_MISMATCH' }),
      fingerprintIssue({ ...base, screen: '订单详情' }),
    ]);
    expect(prints.size).toBe(5);
  });

  it('treats a missing error code and a missing screen as empty, not as another value', () => {
    const { error_code: _code, screen: _screen, ...withoutBoth } = base;
    expect(fingerprintIssue(withoutBoth)).toBe(fingerprintIssue({ ...withoutBoth, error_code: '', screen: '' }));
  });
});

/**
 * The end an issue was hit on, and the two questions the fingerprint must keep out of it.
 *
 * `platform` is the one field of an issue that is stored and shown but deliberately not hashed: the
 * fingerprint names the defect, and a defect the platform has is one defect however many ends it was
 * met on. If it were hashed, "import_glossary_terms 500" filed from an iOS workspace and from an
 * Android one would be two rows with one sighting each — halving the count that says how many Agents
 * hit it, which is the number triage sorts by.
 */
describe('the end an issue was hit on', () => {
  it('does not change the fingerprint, however it is spelled', () => {
    const issue = { tool: 'upload_screen_mockup', kind: 'ui' as const, title: '坐标出框了', screen: '我的课程' };
    const bare = fingerprintIssue(issue);
    expect(fingerprintIssue({ ...issue, platform: 'ios' })).toBe(bare);
    expect(fingerprintIssue({ ...issue, platform: 'android' })).toBe(bare);
  });

  it('accepts the four ends the platform has, and nothing else', () => {
    for (const platform of ['ios', 'android', 'web', 'universal']) {
      expect(platformSchema.safeParse(platform).success, platform).toBe(true);
    }
    for (const wrong of ['iOS', 'iPhone', 'native', '']) {
      expect(platformSchema.safeParse(wrong).success, wrong).toBe(false);
    }
  });
});
