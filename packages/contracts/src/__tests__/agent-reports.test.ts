import { describe, expect, it } from 'vitest';
import { fingerprintIssue, normalizeIssueTitle } from '../agent-reports';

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
