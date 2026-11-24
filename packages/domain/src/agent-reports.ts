import { Prisma, type TenantPrisma } from '@localehub/database';
import type { ActorContext } from '@localehub/permissions';
import {
  AGENT_EVIDENCE_MAX_BYTES,
  AGENT_ISSUE_MAX_BYTES,
  ErrorCode,
  LocaleHubError,
  fingerprintIssue,
  type AgentIssueKind,
} from '@localehub/contracts';
import { prepareEvidence } from './redact';

/**
 * Agent feedback, the write half: what `report_session` puts in the database.
 *
 * An Agent's session ends with one call — a summary and 0..n issues, each carrying the raw tool input
 * and the platform's answer. This module turns that into rows in `agent_reports` and
 * `agent_report_issues`. Three things are worth knowing before reading it:
 *
 *   - **The wire and the columns disagree on purpose, and this is where they meet.** The caller sends
 *     `error_code`, `sessionId` and a lowercase `'ui'`; the columns are `errorCode`, `sessionId` and
 *     `UI`. The mapping happens here and nowhere else, so no snake_case reaches a Prisma call and no
 *     `'ui'` reaches an enum column.
 *   - **Evidence is scrubbed and bounded before it is stored.** `prepareEvidence` redacts first by key
 *     name and then by the shapes a credential takes, and truncates only afterwards (see `redact.ts`).
 *     A report that leaks a token is worse than one that keeps "[redacted]" where the evidence was.
 *   - **Two counters answer two different questions.** `seenBefore` is how many rows with this
 *     fingerprint already existed in the organization *before* this call — triage's "how many Agents
 *     hit this wall?"; `occurrences` is how many issues *this call* collapsed into the row it wrote. One
 *     counter would make a retry look like a new discovery, or a new discovery look like a retry.
 */

/** What the MCP tool hands the domain, in the tool's own (wire) shape. */
export interface AgentReportWriteInput {
  organizationId: string;
  actorId: string | null;
  mcpClientId: string | null;
  sessionId: string | null;
  projectId: string | null;
  summary: string;
  issues: readonly {
    kind: AgentIssueKind;
    tool: string;
    error_code?: string;
    title: string;
    detail: string;
    screen?: string;
    severity?: string;
    input?: unknown;
    response?: unknown;
  }[];
}

/** What the caller gets back: what it read is what was written, with the counters it cannot compute. */
export interface AgentReportWriteResult {
  reportId: string;
  recorded: number;
  issues: { id: string; kind: AgentIssueKind; fingerprint: string; occurrences: number; seenBefore: number }[];
}

/** The wire speaks lowercase, the enum column speaks uppercase. */
const STORED_KIND: Record<AgentIssueKind, 'UI' | 'OMISSION'> = { ui: 'UI', omission: 'OMISSION' };

/** A value the nullable `Json` columns accept: the prepared evidence, or SQL NULL. */
type StoredEvidence = Prisma.InputJsonValue | typeof Prisma.DbNull;

/** One issue after collapsing: the row to write, plus the wire-shaped facts the result echoes back. */
interface PreparedIssue {
  kind: AgentIssueKind;
  fingerprint: string;
  occurrences: number;
  row: {
    kind: 'UI' | 'OMISSION';
    tool: string;
    errorCode: string | null;
    title: string;
    detail: string;
    screen: string | null;
    severity: string | null;
    evidenceInput: StoredEvidence;
    evidenceReturn: StoredEvidence;
    fingerprint: string;
  };
}

/**
 * Write one closing report. Runs on a transaction the caller opened, because the caller is the one who
 * knows how its errors should be handled — and because a report and its issues have to land together.
 */
export async function recordAgentReport(
  input: AgentReportWriteInput,
  tx: Prisma.TransactionClient,
): Promise<AgentReportWriteResult> {
  const { organizationId, actorId, mcpClientId, sessionId, projectId, summary } = input;

  const issues = collapseByFingerprint(input.issues);

  // Counted before anything is inserted: `seenBefore` is "did an Agent hit this wall before this
  // call", and a row this call is about to write is not somebody else's report.
  const seenBefore = new Map<string, number>();
  for (const issue of issues) {
    if (seenBefore.has(issue.fingerprint)) continue;
    seenBefore.set(
      issue.fingerprint,
      await tx.agentReportIssue.count({ where: { organizationId, fingerprint: issue.fingerprint } }),
    );
  }

  const report = await resolveReport(tx, {
    organizationId,
    actorId,
    mcpClientId,
    sessionId,
    projectId,
    summary,
    issueCount: issues.length,
  });

  const recorded: AgentReportWriteResult['issues'] = [];
  for (const issue of issues) {
    const row = await tx.agentReportIssue.create({
      // An issue has no project of its own on the wire: it happened while the caller was working in
      // the report's project, which is where a triager will look for it.
      data: { organizationId, reportId: report.id, projectId, ...issue.row },
      select: { id: true },
    });
    recorded.push({
      id: row.id,
      kind: issue.kind,
      fingerprint: issue.fingerprint,
      occurrences: issue.occurrences,
      seenBefore: seenBefore.get(issue.fingerprint) ?? 0,
    });
  }

  // A new report was created with the final count in hand; an existing one now holds more rows than
  // when it was created, and the summary it carries is the latest word on that session.
  if (report.existed) {
    await tx.agentReport.update({
      where: { id: report.id },
      data: { summary, issueCount: report.issueCount + recorded.length },
    });
  }

  return { reportId: report.id, recorded: recorded.length, issues: recorded };
}

/**
 * The same write, for a caller that has an actor rather than a transaction.
 *
 * The transaction is opened here, and with the bulk budget: the row count is the caller's to choose
 * (up to `AGENT_REPORT_MAX_ISSUES` issues, one row each), which is the same reason every other
 * caller-bounded write in this repository takes the bulk path.
 */
export async function writeAgentReport(
  tenant: TenantPrisma,
  actor: ActorContext,
  input: Omit<AgentReportWriteInput, 'organizationId' | 'actorId' | 'mcpClientId'>,
): Promise<AgentReportWriteResult> {
  return tenant.withOrganizationBulk(actor.organizationId, (tx) =>
    recordAgentReport(
      {
        ...input,
        organizationId: actor.organizationId,
        actorId: actor.userId,
        mcpClientId: actor.mcpClientId ?? null,
      },
      tx,
    ),
  );
}

/**
 * The report this call belongs to: the session's existing one, or a new one.
 *
 * `agent_reports` is unique on `(organization_id, mcp_client_id, session_id)`, and Postgres treats
 * NULLs as distinct — so coalescing happens only when both the client id and the session id are
 * present, which is exactly the case that has an identity to retry under (a token that was already
 * minted, retrying over a flaky link). A user-credential call, and any call without a session id,
 * starts a fresh report. That NULL behaviour is intended and is deliberately not "fixed" with a
 * `NULLS NOT DISTINCT` index: the index is per token, not per person.
 */
async function resolveReport(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string;
    actorId: string | null;
    mcpClientId: string | null;
    sessionId: string | null;
    projectId: string | null;
    summary: string;
    issueCount: number;
  },
): Promise<{ id: string; existed: boolean; issueCount: number }> {
  const existing =
    input.sessionId !== null && input.mcpClientId !== null
      ? await tx.agentReport.findUnique({
          where: {
            organizationId_mcpClientId_sessionId: {
              organizationId: input.organizationId,
              mcpClientId: input.mcpClientId,
              sessionId: input.sessionId,
            },
          },
          select: { id: true, issueCount: true },
        })
      : null;
  if (existing) return { id: existing.id, existed: true, issueCount: existing.issueCount };

  const created = await tx.agentReport.create({
    data: {
      organizationId: input.organizationId,
      projectId: input.projectId,
      actorId: input.actorId,
      mcpClientId: input.mcpClientId,
      sessionId: input.sessionId,
      summary: input.summary,
      issueCount: input.issueCount,
    },
    select: { id: true },
  });
  return { id: created.id, existed: false, issueCount: 0 };
}

/**
 * Collapse the issues of one call that share a fingerprint.
 *
 * Two Agents describing one wall never choose the same words, and neither does one Agent reporting the
 * same issue twice in a call. The first of a group supplies the row — its words, its evidence — and the
 * rest are counted in `occurrences`: the group is one thing to fix, hit N times.
 */
function collapseByFingerprint(issues: AgentReportWriteInput['issues']): PreparedIssue[] {
  const byFingerprint = new Map<string, PreparedIssue>();
  for (const issue of issues) {
    const fingerprint = fingerprintIssue(issue);
    const merged = byFingerprint.get(fingerprint);
    if (merged) {
      merged.occurrences += 1;
      continue;
    }
    byFingerprint.set(fingerprint, { kind: issue.kind, fingerprint, occurrences: 1, row: toRow(issue, fingerprint) });
  }
  return [...byFingerprint.values()];
}

/** One wire-shaped issue, mapped to the columns it is stored in. */
function toRow(issue: AgentReportWriteInput['issues'][number], fingerprint: string): PreparedIssue['row'] {
  const evidence = prepareIssueEvidence(issue.input, issue.response);
  return {
    kind: STORED_KIND[issue.kind],
    tool: issue.tool,
    errorCode: issue.error_code ?? null,
    // Stored as the Agent wrote it. Normalisation exists to make two spellings of one issue share a
    // fingerprint; the page that reads these rows shows human words, and those are the Agent's.
    title: issue.title,
    detail: issue.detail,
    screen: issue.screen ?? null,
    severity: issue.severity ?? null,
    evidenceInput: evidence.input,
    evidenceReturn: evidence.response,
    fingerprint,
  };
}

/**
 * One issue's two pieces of evidence, each inside its own budget and the pair inside the issue's.
 *
 * The pair has its own ceiling because an issue is one thing a triager reads: two pieces that are each
 * acceptable can still add up to a report nobody wants to load.
 */
function prepareIssueEvidence(input: unknown, response: unknown): { input: StoredEvidence; response: StoredEvidence } {
  const prepared = {
    input: prepareEvidence(input, AGENT_EVIDENCE_MAX_BYTES),
    response: prepareEvidence(response, AGENT_EVIDENCE_MAX_BYTES),
  };
  if (evidenceBytes(prepared.input.value) + evidenceBytes(prepared.response.value) <= AGENT_ISSUE_MAX_BYTES) {
    return { input: storeable(prepared.input.value), response: storeable(prepared.response.value) };
  }

  // Both are re-cut to a shared half of the issue's ceiling — `prepareEvidence` again rather than a
  // second truncation written here — and then the total is measured once more instead of being argued
  // from the two budgets. With today's constants (2 × `AGENT_EVIDENCE_MAX_BYTES` = the ceiling) this
  // branch cannot be reached; it is here so the ceiling stays enforced, and measured, if either
  // constant moves.
  const half = Math.floor(AGENT_ISSUE_MAX_BYTES / 2);
  const recut = {
    input: prepareEvidence(input, half),
    response: prepareEvidence(response, half),
  };
  const total = evidenceBytes(recut.input.value) + evidenceBytes(recut.response.value);
  if (total > AGENT_ISSUE_MAX_BYTES) {
    // Unreachable while `prepareEvidence` honours its bound. If it ever fires, the honest answer is a
    // loud failure: storing the report anyway would put a documented ceiling quietly out of reach.
    throw new LocaleHubError(
      ErrorCode.INTERNAL_ERROR,
      `Agent report evidence is ${total} bytes after re-cutting; the ceiling is ${AGENT_ISSUE_MAX_BYTES}`,
      500,
      { bytes: total, limit: AGENT_ISSUE_MAX_BYTES },
    );
  }
  return { input: storeable(recut.input.value), response: storeable(recut.response.value) };
}

/** What the caller sent, as a value the nullable Json column takes: "no evidence" is SQL NULL. */
function storeable(value: unknown): StoredEvidence {
  return value === undefined ? Prisma.DbNull : (value as Prisma.InputJsonValue);
}

/** The serialized size of one piece of evidence — the same measurement `prepareEvidence` budgets in. */
function evidenceBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}
