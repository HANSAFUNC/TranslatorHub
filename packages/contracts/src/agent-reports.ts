import { createHash } from 'node:crypto';

/**
 * What an Agent's report is kept inside, and how one report's issues are told apart.
 *
 * The limits live here in one place because the spec fixes the numbers once (spec: "一次调用 ≤ 20 条
 * 问题"、"每条问题的输入与返回各自序列化后 ≤ 4 KB"、"一条问题整体 ≤ 8 KB"、"summary ≤ 2000 字"…)
 * and every layer that enforces them — the MCP tool that receives a report, the domain that stores
 * it — imports them instead of re-typing the numbers. A limit copied into two places is a limit
 * that lies in one of them.
 *
 * The fingerprint answers the question triage actually asks: is this the same wall a hundred Agents
 * hit, or a new one? Two Agents describing the same failure never choose the same words —
 * "坐标出框了", "坐标出框了。" and " 坐标出框了 " are one issue wearing three coats — so the title is
 * normalised before it is hashed. The fields that define the issue (tool, kind, error code, screen)
 * are hashed as given: they name platform things, so they are stable by construction — `screen` is
 * the one of the five the Agent words itself, and it is hashed as *sent*, before the domain scans and
 * cuts it, so what the hash sees never depends on what storage does with the value afterwards. That is
 * also why `error_code` is an explicit field rather than something parsed out of a free-text response —
 * a parsed code is unstable, and an unstable key both merges what should stay apart and splits what
 * should merge.
 */

/** Summary of the session in the Agent's own words (≤ 2000 字, spec wire shape). */
export const AGENT_REPORT_SUMMARY_MAX = 2000;
/** One issue's detail: 现象、期望、试过什么、为什么没绕过去. */
export const AGENT_REPORT_DETAIL_MAX = 2000;
/** One line naming the issue. */
export const AGENT_REPORT_TITLE_MAX = 200;
/** The tool, command or step the Agent was in when it went wrong. */
export const AGENT_REPORT_TOOL_MAX = 120;
/**
 * The UI page an issue is about, when the Agent names one.
 *
 * The only field of the fingerprint whose value the Agent words itself: `tool` and `error_code` name
 * platform things, while a screen is whatever the Agent decided to call the page it was looking at.
 * So it is bounded here and treated as prose downstream (scanned, then cut) — while the fingerprint
 * keeps hashing it as sent, which is what the plan fixed at 120 alongside `tool`.
 */
export const AGENT_REPORT_SCREEN_MAX = 120;
/** The platform's own error code (FRAME_OVERFLOW / KEY_NOT_IMPORTED …). */
export const AGENT_REPORT_CODE_MAX = 80;
/** How many issues one report may carry — more is a runaway caller, not a bigger report. */
export const AGENT_REPORT_MAX_ISSUES = 20;
/** One piece of evidence (tool input or platform answer), serialized, after redaction. */
export const AGENT_EVIDENCE_MAX_BYTES = 4096;
/** One issue as a whole, both pieces of evidence together. */
export const AGENT_ISSUE_MAX_BYTES = 8192;

/** A screen the platform drew wrong, or a thing the platform never gave the Agent. */
export type AgentIssueKind = 'ui' | 'omission';

/** What triage can say about a fingerprint's rows: fixed, or declined with a reason. */
export type AgentIssueStatusValue = 'open' | 'fixed' | 'wontfix';

/**
 * Collapse the differences a second Agent will inevitably introduce into the same title:
 * whitespace, trailing sentence punctuation, letter case. CJK carries no case, so the last step
 * touches ASCII only.
 *
 * Whitespace is removed outright rather than collapsed to a single space. The module's own tests
 * pin a line-wrap after a fullwidth colon (`FRAME_OVERFLOW：\n坐标出框了`) to the unwrapped form, and
 * Chinese writes no spaces, so a space next to that text is wrap noise. The normalised title is
 * only ever hashed — the stored title stays the Agent's words — so an identifier loses nothing by
 * dropping word boundaries, and gains stability against every kind of whitespace variation.
 */
export function normalizeIssueTitle(title: string): string {
  return title
    .replace(/\s+/g, '')
    .replace(/[。．.!！?？；;]+$/, '')
    .toLowerCase();
}

/**
 * Stable identity of one issue: the five fields that define it, hashed. Same wall, same
 * fingerprint, however the title was phrased; different tool, kind, error code or screen, different
 * fingerprint. Absent optional fields hash as empty strings — a missing error code and an explicit
 * empty one are the same issue, not two.
 */
export function fingerprintIssue(issue: {
  tool: string;
  kind: AgentIssueKind;
  error_code?: string;
  title: string;
  screen?: string;
  /**
   * Accepted and ignored, so that a caller can hand this function the issue it has.
   *
   * The end an issue was hit on is shown and filtered on, and deliberately not hashed: a defect the
   * platform has is one defect however many ends it was met on, and hashing the end would split
   * "import_glossary_terms 500" into an iOS row and an Android row, halving the count triage sorts by.
   */
  platform?: string | null;
}): string {
  const identity = [
    issue.tool,
    issue.kind,
    issue.error_code ?? '',
    normalizeIssueTitle(issue.title),
    issue.screen ?? '',
  ].join('\u0000');
  return createHash('sha256').update(identity).digest('hex').slice(0, 32);
}
