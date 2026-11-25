import { Prisma, type TenantPrisma } from '@localehub/database';
import type { ActorContext } from '@localehub/permissions';
import {
  AGENT_EVIDENCE_MAX_BYTES,
  AGENT_ISSUE_MAX_BYTES,
  AGENT_REPORT_CODE_MAX,
  AGENT_REPORT_DETAIL_MAX,
  AGENT_REPORT_MAX_ISSUES,
  AGENT_REPORT_SCREEN_MAX,
  AGENT_REPORT_SUMMARY_MAX,
  AGENT_REPORT_TITLE_MAX,
  AGENT_REPORT_TOOL_MAX,
  ErrorCode,
  LocaleHubError,
  fingerprintIssue,
  platformSchema,
  type AgentIssueKind,
  type AgentIssueStatusValue,
  type PlatformName,
} from '@localehub/contracts';
import { prepareEvidence, scanForSecrets } from './redact';

/**
 * Agent feedback: the half `report_session` writes, and the half platform staff triage from.
 *
 * An Agent's session ends with one call — a summary and 0..n issues, each carrying the raw tool input
 * and the platform's answer. This module turns that into rows in `agent_reports` and
 * `agent_report_issues`, and reads those rows back as one line per fingerprint. Six things are worth
 * knowing before reading it:
 *
 *   - **The wire and the columns disagree on purpose, and this is where they meet.** The caller sends
 *     `error_code`, `sessionId` and a lowercase `'ui'`; the columns are `errorCode`, `sessionId` and
 *     `UI`. The mapping happens here and nowhere else, so no snake_case reaches a Prisma call and no
 *     `'ui'` reaches an enum column — in either direction: what a read hands back speaks the wire
 *     again.
 *   - **Everything the Agent wrote is scrubbed before it is stored, prose included.** The evidence goes
 *     through `prepareEvidence` (both layers, then a byte budget); `summary`, `title`, `detail` and
 *     `severity` get the same value-level scan, because free text is exactly where a token comes back
 *     at us. A report that leaks a credential is worse than one that keeps "[redacted]" where the
 *     words were.
 *   - **Nothing is refused for being long, except a runaway issue count.** Field limits cut and mark
 *     (`clip`) rather than reject: the report is the deliverable, and losing it to a long field is the
 *     failure this feature exists to prevent. More than `AGENT_REPORT_MAX_ISSUES` issues is the one
 *     thing that *is* refused — a caller sending 30 has a bug, and silently dropping reported problems
 *     would be worse than telling it so.
 *   - **Two counters answer two different questions.** `seenBefore` is how many rows with this
 *     fingerprint already existed in the organization *before* this call — triage's "how many Agents
 *     hit this wall?"; `occurrences` is how many issues *this call* collapsed into the row it wrote. One
 *     counter would make a retry look like a new discovery, or a new discovery look like a retry.
 *   - **Cross-organization reading happens in one function.** `withPlatformStaff` is the only caller of
 *     `withoutTenantScope` here, and the only thing standing between an ordinary token and every
 *     tenant's rows; its own comment explains why that check cannot live in the callers.
 *   - **No answer to a blocked Agent is a dead end until somebody reads it.** The read half exists so
 *     that "10 个 Agent 都撞上" is one line with a count, not ten reports — and so that a fix is
 *     recorded against the fingerprint, which is what tells the next reader whether this is the same
 *     wall as last time. Each line carries the newest sighting's own words *and* that report's
 *     wrap-up, because "what was the Agent doing when it hit this" is the first question triage asks.
 */

/** What the MCP tool hands the domain, in the tool's own (wire) shape. */
export interface AgentReportWriteInput {
  organizationId: string;
  actorId: string | null;
  /** Who is filing: the actor's own kind, because `agent_reports.actor_type` has a default, not a fact. */
  actorType: 'user' | 'mcp' | 'system';
  mcpClientId: string | null;
  sessionId: string | null;
  projectId: string | null;
  summary: string;
  issues: readonly {
    kind: AgentIssueKind;
    tool: string;
    // The three optional text fields admit `null` because the wire does: a caller that fills its JSON
    // from a template emits `null` for what it is not filling in, and a type that only says `undefined`
    // would make every one of those calls a lie about what actually arrives. `optionalText` below is
    // where the two spellings become one.
    error_code?: string | null;
    title: string;
    detail: string;
    screen?: string | null;
    /**
     * The end the Agent hit it on (`ios` / `android` / `web` / `universal`), when it named one.
     *
     * Deliberately **not** part of the fingerprint, and the one field here where that deserves a
     * sentence: the fingerprint names the defect, and a defect the platform has — a tool answering 500,
     * a guide that never mentioned a step — is one defect however many ends it was met on. Hashing the
     * end would split "import_glossary_terms 500" into an iOS row and an Android row and halve the count
     * that says how many Agents hit it. What the column is for is the other two questions: which end to
     * go and reproduce on, and "是否安卓那一类".
     */
    platform?: string | null;
    severity?: string | null;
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

/**
 * The wire speaks lowercase, the enum column speaks uppercase — here and back again.
 *
 * Exported because the mapping is a fact about the *columns* (`UI`/`OPEN` in Postgres, `'ui'`/`'open'`
 * on the wire) rather than about either read: the API's organization-scoped read of the same rows
 * (see `apps/api/src/modules/organizations/organizations.service.ts`'s `listAgentFeedback`) has to
 * spell a group the way the MCP tool spells it, and a second copy of these three tables is a spelling
 * that gets corrected in one of them. The module's own claim — that this is where the mapping happens
 * and nowhere else — is what exporting them keeps true.
 */
export const STORED_KIND: Record<AgentIssueKind, 'UI' | 'OMISSION'> = { ui: 'UI', omission: 'OMISSION' };
export const WIRE_KIND: Record<'UI' | 'OMISSION', AgentIssueKind> = { UI: 'ui', OMISSION: 'omission' };

/** The same disagreement on `status`, written out for both directions. */
const STORED_STATUS: Record<AgentIssueStatusValue, 'OPEN' | 'FIXED' | 'WONTFIX'> = {
  open: 'OPEN',
  fixed: 'FIXED',
  wontfix: 'WONTFIX',
};
export const WIRE_STATUS: Record<'OPEN' | 'FIXED' | 'WONTFIX', AgentIssueStatusValue> = {
  OPEN: 'open',
  FIXED: 'fixed',
  WONTFIX: 'wontfix',
};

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
    /** The end it was hit on, when the caller named one the platform has. Never part of the fingerprint. */
    platform: PlatformName | null;
    severity: string | null;
    evidenceInput: StoredEvidence;
    evidenceReturn: StoredEvidence;
    fingerprint: string;
    // The column the read sums over a fingerprint's rows, so it is part of the row rather than a
    // number that lives only in the response: a collapse inside one call is invisible to triage
    // until it is written down.
    occurrences: number;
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
  const { organizationId, actorId, actorType, mcpClientId, sessionId, projectId } = input;

  // The one thing this path refuses. A report that arrives with 30 issues is a runaway caller, and
  // silently keeping 20 of them would hide exactly what the Agent went out of its way to say.
  if (input.issues.length > AGENT_REPORT_MAX_ISSUES) {
    throw new LocaleHubError(
      ErrorCode.VALIDATION_ERROR,
      `一次收尾最多 ${AGENT_REPORT_MAX_ISSUES} 条问题，这次带了 ${input.issues.length} 条。只报最值得修的那些，其余写进 summary。`,
      422,
      { limit: AGENT_REPORT_MAX_ISSUES, actual: input.issues.length },
    );
  }

  // Prose, so it gets the same scan the issue fields get — and the same ceiling, cut rather than
  // refused.
  const summary = clip(scanProse(input.summary), AGENT_REPORT_SUMMARY_MAX);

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
    actorType,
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
 *
 * `actorType` is the actor's `kind` rather than its optional `actorType`: the column tells a reader who
 * filed the report, and a field that can be missing would leave the column's `'mcp'` default answering
 * for a caller that was never an MCP client.
 */
export async function writeAgentReport(
  tenant: TenantPrisma,
  actor: ActorContext,
  input: Omit<AgentReportWriteInput, 'organizationId' | 'actorId' | 'actorType' | 'mcpClientId'>,
): Promise<AgentReportWriteResult> {
  return tenant.withOrganizationBulk(actor.organizationId, (tx) =>
    recordAgentReport(
      {
        ...input,
        organizationId: actor.organizationId,
        actorId: actor.userId,
        actorType: actor.kind,
        mcpClientId: actor.mcpClientId ?? null,
      },
      tx,
    ),
  );
}

/* ------------------------------------------------------------------------ read & triage */

/** One fingerprint as triage sees it: the rows behind it collapsed into the single line to work from. */
export interface AgentReportListItem {
  fingerprint: string;
  kind: AgentIssueKind;
  tool: string;
  errorCode: string | null;
  title: string;
  screen: string | null;
  /**
   * Where the group was last seen, and in which project — context for the sample below rather than an
   * ownership claim. A fingerprint is shared by every organization that hit the same wall, and the fix
   * this read leads to is a fix to the platform, not to one tenant's copy of the report.
   */
  organizationId: string;
  projectId: string | null;
  /** The project's name, so a maintainer reads "高研院iOS 工程" rather than a uuid. */
  projectName: string | null;
  /** Which end the newest sighting was on, when its caller named one. Never part of the fingerprint. */
  platform: PlatformName | null;
  /**
   * Which credential filed the newest sighting: the MCP client's own name and the prefix of the token
   * it was issued on.
   *
   * Taken from the token rather than from anything the caller said about itself, for the reason the
   * audit trail gives about the actor: an Agent naming its own workspace is unverifiable, while the
   * token is the thing an operator can look up and revoke. Null when the row did not come in on one.
   */
  reporter: { name: string; tokenPrefix: string } | null;
  /**
   * The wrap-up of the report the newest sighting came in on: what that Agent was doing, what state it
   * left the platform in, what it still had to do — in its own words.
   *
   * The write side requires it of every session, including the ones that went fine, and says so at
   * length; this is where it pays off. An issue on its own is a sentence about a defect, and the
   * question triage has to answer first is "on which road did the Agent hit it" — which is a question
   * only this field answers. Like everything else here it is scrubbed free text, and like the whole
   * read it is platform-staff-only: `agent_reports` is a tenant table behind RLS, and this read is the
   * one path that opens the bypass.
   */
  summary: string;
  /** The report the sample belongs to, and the session it was filed under when the caller named one. */
  reportId: string;
  sessionId: string | null;
  /** Sightings summed over the group's rows: each row counts the wire issues it collapsed itself. */
  occurrences: number;
  openCount: number;
  fixedCount: number;
  lastSeenAt: Date;
  /** The newest sighting's words, with that same sighting's evidence behind them. */
  sampleDetail: string;
  evidenceInput: unknown;
  evidenceReturn: unknown;
}

/** What a maintenance read narrows to. `status` defaults to `open`; nothing else is filtered out. */
export interface AgentReportFilters {
  status?: AgentIssueStatusValue;
  kind?: AgentIssueKind;
  limit?: number;
}

/**
 * How many groups one read returns when the caller names no limit.
 *
 * A bound rather than a page: the MCP tool's schema states its own ceiling, and this is what a caller
 * that asks for nothing gets — enough to see the shape of the backlog, without a payload that grows
 * with every Agent that ever ran.
 */
const DEFAULT_LIST_LIMIT = 100;

/**
 * Run a maintenance read the way the platform team runs it: every organization's rows, one transaction.
 *
 * This is the only place in the domain that calls `withoutTenantScope`, and the only reason the check
 * below sits here rather than in each caller. That bypass is a session setting — `SET LOCAL
 * app.bypass_rls = on` — and PostgreSQL asks nothing about who sets it: the policy is
 * `organization_id = current_organization_id() OR rls_bypassed()`, and the flag *is* `rls_bypassed()`.
 * A connection that sets it reads every tenant's rows, and the database will not stop it. So the gate
 * cannot be "a check the tool ought to remember to make": it is this function, and a caller inherits it
 * by having nowhere else to go.
 *
 * `isPlatformAdmin !== true` rather than a truthiness test, because the flag is absent on nearly every
 * actor and `undefined` has to mean no. An organization role is deliberately not enough: the caller
 * belonging to *one* organization says nothing about the others this read crosses.
 */
export async function withPlatformStaff<T>(
  tenant: TenantPrisma,
  actor: ActorContext,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if (actor.isPlatformAdmin !== true) {
    throw new LocaleHubError(
      // A platform-admin gate is this repository's `ROLE_INSUFFICIENT` + 403 — the API's own
      // `system/queues` gate reads the same flag and answers the same way — and there is no separate
      // "forbidden" code in `@localehub/contracts` to reach for.
      ErrorCode.ROLE_INSUFFICIENT,
      '只有平台侧能读所有组织的反馈',
      403,
    );
  }
  return tenant.withoutTenantScope(fn);
}

/**
 * The maintenance read: every organization's agent reports, one line per fingerprint.
 *
 * Grouping happens in memory over the rows of one `kind`, because the groups are what is small and the
 * queries are not: a `groupBy` would still need a second pass for the sample row and its evidence, and
 * the counts that matter (open vs fixed, plus `wontfix` as a filter) are per group rather than per
 * status. The read is deliberately not row-limited — a `take` on rows would silently shrink the
 * counters that are the whole point of the read — so `limit` bounds groups after the fact.
 */
export async function listAgentReports(
  tenant: TenantPrisma,
  actor: ActorContext,
  filters: AgentReportFilters,
): Promise<AgentReportListItem[]> {
  // "Default only open" is the useful default and not a filter the caller has to remember: a wall that
  // ten Agents hit is worth more than a `fixed` row nobody needs to look at again.
  const status = filters.status ?? 'open';
  return withPlatformStaff(tenant, actor, async (tx) => {
    const rows = await tx.agentReportIssue.findMany({
      // `kind` is part of the fingerprint itself (it is hashed into it), so narrowing by kind cannot
      // split a group; `status` is not, which is why it filters whole groups afterwards instead.
      where: filters.kind === undefined ? {} : { kind: STORED_KIND[filters.kind] },
      // Oldest first, so each later row overwrites the sample fields: the line a triager reads carries
      // the newest sighting's words, organization, project and evidence.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      // The wrap-up of the report the row came in on, so a group arrives with the sentence describing
      // what the Agent was doing when it hit the wall — the summary's stated purpose. A join inside
      // this transaction, so it inherits the same single RLS bypass `withPlatformStaff` opened and
      // adds no second way into `agent_reports`.
      include: { report: { select: { id: true, summary: true, sessionId: true, mcpClientId: true } } },
    });
    // Which credential filed each group and in which project, resolved in the same transaction the
    // rows were read in: `mcp_clients` and `projects` carry their own policies, and the ids in hand
    // came from a query this transaction already scoped.
    const context = await loadReportContext(tx, rows);
    return (
      collapseRows(rows, context)
        .filter((group) => group.counts[status] > 0)
        .map((group) => group.item)
        // Most-hit first — "10 个 Agent 都撞上" is the line worth reading — and the most recently seen of
        // two equally-hit walls first, because a tie has to resolve somehow and "somehow" would mean a
        // limited read answering differently between calls.
        .sort((a, b) => b.occurrences - a.occurrences || b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
        .slice(0, Math.max(0, filters.limit ?? DEFAULT_LIST_LIMIT))
    );
  });
}

/**
 * Say what happened to one fingerprint: `fixed` if the report led to a change, `wontfix` if it will
 * not — with a note naming what was changed, because without it the next reader cannot tell whether
 * last round fixed this wall or a neighbouring one.
 *
 * Every row of the fingerprint moves, in every organization: the group is the platform's rather than a
 * tenant's (see `AgentReportListItem`), and a fix that left another organization's rows open would put
 * the same wall straight back in the queue of the next Agent that hits it.
 */
export async function setAgentReportStatus(
  tenant: TenantPrisma,
  actor: ActorContext,
  input: { fingerprint: string; status: AgentIssueStatusValue; note?: string | null },
): Promise<{ updated: number }> {
  // `note: null` is a caller saying "no note", the same as leaving it out — and it is how a tool that
  // fills its JSON from a template always says it (see `optionalText`).
  const note = optionalText(input.note);
  return withPlatformStaff(tenant, actor, async (tx) => {
    const updated = await tx.agentReportIssue.updateMany({
      where: { fingerprint: input.fingerprint },
      data: {
        status: STORED_STATUS[input.status],
        // A note is prose a person writes for the next reader, so it is scanned and cut like the rest
        // of the free text here — and it is SQL NULL, not `''`, when none was given, so that "no note"
        // and "an empty note" stay different answers.
        resolvedNote: note === undefined ? null : clip(scanProse(note), AGENT_REPORT_DETAIL_MAX),
      },
    });
    return { updated: updated.count };
  });
}

/** The columns the read half uses, spelled out: the projection is a choice, not an accident. */
interface IssueRow {
  organizationId: string;
  projectId: string | null;
  kind: 'UI' | 'OMISSION';
  status: 'OPEN' | 'FIXED' | 'WONTFIX';
  tool: string;
  errorCode: string | null;
  title: string;
  detail: string;
  screen: string | null;
  platform: PlatformName | null;
  fingerprint: string;
  occurrences: number;
  createdAt: Date;
  evidenceInput: unknown;
  evidenceReturn: unknown;
  /**
   * The report this row was filed in — where the wrap-up that gives the row its context lives, and
   * where the credential that filed it is recorded.
   */
  report: { id: string; summary: string; sessionId: string | null; mcpClientId: string | null };
}

/** A group while it is being built: the counters it is summed from, plus the line the caller reads. */
interface GroupedReport {
  item: AgentReportListItem;
  counts: Record<AgentIssueStatusValue, number>;
}

/** What one row has to carry for the grouping to collapse it. */
export interface CollapsibleIssueRow {
  /** The issue's identity: every row sharing it is one thing to fix, hit N times. */
  fingerprint: string;
  /** As stored — the counters are keyed by the wire's spelling of it. */
  status: 'OPEN' | 'FIXED' | 'WONTFIX';
  /** Sightings this single row already collapsed when it was written. */
  occurrences: number;
  /** What decides which row becomes the group's sample: the newest one wins. */
  createdAt: Date;
}

/** One fingerprint collapsed, plus the line the caller asked to have built out of it. */
export interface CollapsedGroup<TRow, TItem> {
  /** The newest row of the group — the one `item` was built from. */
  sample: TRow;
  occurrences: number;
  counts: Record<AgentIssueStatusValue, number>;
  item: TItem;
}

/**
 * The transaction shape this needs, written out rather than borrowed.
 *
 * Both readers of these rows call it — the platform-wide one behind `withPlatformStaff`, the
 * organization-scoped one in the API — and neither of them should have to pass its own Prisma flavour
 * for the other's sake. A `Prisma.TransactionClient` satisfies this structurally; what it buys is that
 * the two reads cannot drift into resolving names two different ways.
 */
export interface ReportContextLookup {
  mcpClient: {
    findMany(args: {
      where: { id: { in: string[] } };
      select: { id: true; name: true; tokenPrefix: true };
    }): Promise<{ id: string; name: string; tokenPrefix: string }[]>;
  };
  project: {
    findMany(args: { where: { id: { in: string[] } }; select: { id: true; name: true } }): Promise<
      { id: string; name: string }[]
    >;
  };
}

/** The names behind the ids a group carries: which credential filed it, which project it was seen in. */
export interface ReportContext {
  /** MCP clients by id — `name` is what the caller called its token, `tokenPrefix` what an operator revokes. */
  clients: Map<string, { name: string; tokenPrefix: string }>;
  projects: Map<string, string>;
}

/**
 * Resolve what a group is *about* beyond the defect: which credential filed it and in which project.
 *
 * Both ids come from rows the caller already read through its own scope, which is the reasoning the
 * audit read next door uses for the same two joins: the caller's scoped query is what decided which
 * ids are in hand, and `mcp_clients` (like `projects`) carries a row-level policy that would otherwise
 * hide an organization's own token from an organization admin reading its own feedback.
 */
export async function loadReportContext(
  tx: ReportContextLookup,
  rows: readonly { projectId: string | null; report: { mcpClientId: string | null } }[],
): Promise<ReportContext> {
  const clientIds = [...new Set(rows.map((row) => row.report.mcpClientId).filter((id): id is string => Boolean(id)))];
  const projectIds = [...new Set(rows.map((row) => row.projectId).filter((id): id is string => Boolean(id)))];
  const [clients, projects] = await Promise.all([
    clientIds.length
      ? tx.mcpClient.findMany({ where: { id: { in: clientIds } }, select: { id: true, name: true, tokenPrefix: true } })
      : Promise.resolve([]),
    projectIds.length
      ? tx.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, name: true } })
      : Promise.resolve([]),
  ]);
  return {
    clients: new Map(clients.map((client) => [client.id, { name: client.name, tokenPrefix: client.tokenPrefix }])),
    projects: new Map(projects.map((project) => [project.id, project.name])),
  };
}

/**
 * Collapse rows into one line per fingerprint.
 *
 * Rows must arrive oldest first. The newest row of a group supplies the sample — its words, its
 * organization, its project, its report's wrap-up, its evidence, its clock — while the counters
 * describe every row the group has ever had, which is what makes a recurrence visible rather than a
 * reopening: two fixed sightings and one new open one read as "已修 2 / 又有 1", not as a group that
 * went back to open.
 *
 * Shared by both readers of these rows rather than written twice. They agree on what one group *is*
 * — which row becomes the sample, how `occurrences` and the per-status counters add up — and differ
 * only in the columns they project (this file's read names the organization a group was last seen
 * in; the API's organization-scoped read carries the status and triage's note). A rule copied into
 * two places is a rule that gets updated in one of them, and "同一个问题被报了几次" is exactly the
 * number nobody would notice going wrong.
 *
 * Rows, not issues: the write path's `collapseByFingerprint` below folds the issues of one call
 * before they are ever written, and the two are different operations on different input. Both keys
 * are the fingerprint, which is the point of the fingerprint — but this one takes stored rows and
 * answers what triage reads.
 */
export function collapseRowsByFingerprint<TRow extends CollapsibleIssueRow, TItem>(
  rows: readonly TRow[],
  toItem: (sample: TRow, occurrences: number, counts: Record<AgentIssueStatusValue, number>) => TItem,
): CollapsedGroup<TRow, TItem>[] {
  const byFingerprint = new Map<string, { sample: TRow; occurrences: number; counts: Record<AgentIssueStatusValue, number> }>();
  for (const row of rows) {
    const group = byFingerprint.get(row.fingerprint) ?? {
      sample: row,
      occurrences: 0,
      counts: { open: 0, fixed: 0, wontfix: 0 },
    };
    group.sample = row;
    group.occurrences += row.occurrences;
    group.counts[WIRE_STATUS[row.status]] += 1;
    byFingerprint.set(row.fingerprint, group);
  }

  return [...byFingerprint.values()].map(({ sample, occurrences, counts }) => ({
    sample,
    occurrences,
    counts,
    item: toItem(sample, occurrences, counts),
  }));
}

/**
 * The platform-wide read's line for one group: the fields `AgentReportListItem` carries, taken from
 * the sample the shared grouping picked. Which row that is, and what the counters mean, is
 * `collapseRowsByFingerprint`'s to say — this function only projects the columns triage reads.
 */
function collapseRows(rows: readonly IssueRow[], context: ReportContext): GroupedReport[] {
  return collapseRowsByFingerprint(rows, (sample, occurrences, counts) => ({
    fingerprint: sample.fingerprint,
    kind: WIRE_KIND[sample.kind],
    tool: sample.tool,
    errorCode: sample.errorCode,
    title: sample.title,
    screen: sample.screen,
    platform: sample.platform,
    organizationId: sample.organizationId,
    projectId: sample.projectId,
    projectName: sample.projectId === null ? null : (context.projects.get(sample.projectId) ?? null),
    reporter:
      sample.report.mcpClientId === null ? null : (context.clients.get(sample.report.mcpClientId) ?? null),
    // From the sample's own report, so the wrap-up on the line is the one that belongs to the
    // words and the evidence beside it — a session's second sighting should not be explained by
    // the summary of its first.
    summary: sample.report.summary,
    reportId: sample.report.id,
    sessionId: sample.report.sessionId,
    occurrences,
    openCount: counts.open,
    fixedCount: counts.fixed,
    lastSeenAt: sample.createdAt,
    sampleDetail: sample.detail,
    evidenceInput: sample.evidenceInput,
    evidenceReturn: sample.evidenceReturn,
  }));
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
    actorType: 'user' | 'mcp' | 'system';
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
      // Left as first written on the coalescing path below: a retry under the same token and session is
      // the same filing, and the kind that opened it is the honest answer for who filed it.
      actorType: input.actorType,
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
 *
 * The rows are built once every issue has been seen, because the count is only final then and
 * `occurrences` is one of the columns. That column is what the read sums to get a group's sighting
 * count, so a group whose issues were collapsed inside one call says 2 while it has one row — the
 * difference between "how many times was this hit" and "how many rows does it have", which is exactly
 * the difference a recurrence has to be visible through.
 */
function collapseByFingerprint(issues: AgentReportWriteInput['issues']): PreparedIssue[] {
  const byFingerprint = new Map<string, { issue: FoldedIssue; fingerprint: string; occurrences: number }>();
  for (const wire of issues) {
    // The one place the wire's optional text fields are folded to the single convention `undefined`,
    // before anything reads them: the fingerprint hashes them and the row stores them, and neither
    // should have to know that the caller may have spelled "not set" as `null`. See `optionalText`.
    const issue: FoldedIssue = {
      ...wire,
      error_code: optionalText(wire.error_code),
      screen: optionalText(wire.screen),
      platform: optionalText(wire.platform),
      severity: optionalText(wire.severity),
    };
    // Hashed here, on the folded value and *before* `toRow` scans and cuts anything: the fingerprint
    // has to name the issue the Agent sent, not the row that ends up stored. Moving this line below
    // the row construction would re-key every group already in the database the moment storage
    // started treating a field differently from the hash — `screen` is the field that just did.
    const fingerprint = fingerprintIssue(issue);
    const merged = byFingerprint.get(fingerprint);
    if (merged) {
      merged.occurrences += 1;
      continue;
    }
    byFingerprint.set(fingerprint, { issue, fingerprint, occurrences: 1 });
  }

  return [...byFingerprint.values()].map((group) => ({
    kind: group.issue.kind,
    fingerprint: group.fingerprint,
    occurrences: group.occurrences,
    row: toRow(group.issue, group.fingerprint, group.occurrences),
  }));
}

/**
 * One wire-shaped issue after the fold: a field the caller did not set is `undefined`, never `null`.
 *
 * The split is the module's own. `AgentReportWriteInput` says what the wire may send, `null` included;
 * this says what the code past the entrance works with, so that every read below is a plain
 * `=== undefined` check rather than a decision about which spelling of "nothing" it got.
 */
type FoldedIssue = Omit<AgentReportWriteInput['issues'][number], 'error_code' | 'screen' | 'platform' | 'severity'> & {
  error_code?: string;
  screen?: string;
  platform?: string;
  severity?: string;
};

/**
 * The end the caller named, or null when it named something the platform does not have.
 *
 * The column is an enum, so this is the one place a value from the wire either becomes an end or
 * becomes nothing at all — a typo must not turn into a failed insert for the whole report, and it must
 * not turn into a fifth end either. Parsed rather than cast, because the parser is the thing that knows
 * the four spellings.
 */
function optionalPlatform(value: string | undefined): PlatformName | null {
  const parsed = platformSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** One wire-shaped issue, mapped to the columns it is stored in. */
function toRow(issue: FoldedIssue, fingerprint: string, occurrences: number): PreparedIssue['row'] {
  const evidence = prepareIssueEvidence(issue.input, issue.response);
  return {
    kind: STORED_KIND[issue.kind],
    // `tool` and `error_code` are identifiers, not prose: cut to their own limits, never scanned
    // (the same reason `fingerprintIssue` hashes them as given).
    tool: clip(issue.tool, AGENT_REPORT_TOOL_MAX),
    errorCode: issue.error_code === undefined ? null : clip(issue.error_code, AGENT_REPORT_CODE_MAX),
    // Stored as the Agent wrote it. Normalisation exists to make two spellings of one issue share a
    // fingerprint; the page that reads these rows shows human words, and those are the Agent's.
    title: clip(scanProse(issue.title), AGENT_REPORT_TITLE_MAX),
    detail: clip(scanProse(issue.detail), AGENT_REPORT_DETAIL_MAX),
    // `screen` is the one field of the fingerprint the Agent words itself — `tool` and `error_code`
    // name platform things, a screen name is whatever it decided to call the page it was looking at —
    // so it is treated as the free text it is: scanned like the title, then cut to its own limit. The
    // fingerprint is unaffected: it hashed the folded value in `collapseByFingerprint`, before this
    // function ran, so nothing already grouped re-keys when this treatment changes.
    screen: issue.screen === undefined ? null : clip(scanProse(issue.screen), AGENT_REPORT_SCREEN_MAX),
    // An enum column, so an unknown spelling is dropped rather than stored: the tool schema already
    // restricts it to the four ends, and a second entrance (a caller reaching the domain directly)
    // would otherwise turn a typo into a failed insert for the whole report.
    platform: optionalPlatform(issue.platform),
    // `severity` is free text here — the spec's `'blocker' | 'friction' | 'nit'` is a shape the tool
    // schema enforces, not one this column promises — so it gets the prose treatment too: a credential
    // pasted into any field reaches the database, and this is not a field a triager expects to be long,
    // so it borrows the smallest ceiling the contract states instead of inventing one.
    //
    // Deliberately not part of the fingerprint: `fingerprintIssue` hashes tool, kind, error code, title
    // and screen, because those say *what went wrong*. Severity says how urgent one sighting felt, so
    // hashing it would split one wall into two groups the moment two Agents disagreed about the word.
    severity: issue.severity === undefined ? null : clip(scanProse(issue.severity), AGENT_REPORT_CODE_MAX),
    evidenceInput: evidence.input,
    evidenceReturn: evidence.response,
    fingerprint,
    occurrences,
  };
}

/**
 * An optional field the wire sent, with its JSON `null` read as "not set".
 *
 * A caller that fills its JSON from a template — which is what an Agent does — emits `null` for every
 * optional field it is not filling in, so this is the ordinary shape of the input rather than a corner.
 * This repository's types for those fields said `string | undefined`, and the `null` therefore arrived
 * at code that only ever expected a string: `clip` asks for `text.length`, throws `TypeError`, and the
 * whole report is lost over one unset optional field. So the two spellings of "nothing" are folded into
 * one where the wire's fields enter this module, and `undefined` is the only convention from there on —
 * every optional column writes SQL NULL for it.
 *
 * Folded once, at the entrance, rather than defensively inside `clip`: `clip` and `scanProse` keep one
 * job each, and a `null` reaching them is a bug rather than a second input shape. Required fields
 * (`summary`, `title`, `detail`, `tool`) are deliberately not folded — a `null` there is a caller
 * sending a malformed report, which the tool's schema rejects by field name, not something to quietly
 * store as empty text.
 */
function optionalText(value: string | null | undefined): string | undefined {
  return value ?? undefined;
}

/**
 * Appended to a field that was longer than its limit, so a reader can tell a cut from a short answer.
 */
const TRUNCATED_MARKER = '…[truncated]';

/**
 * A field the Agent wrote as prose, with anything credential-shaped replaced by `[redacted]`.
 *
 * `summary`, `title`, `detail` and `severity` are free text — exactly where an Agent pastes an upstream
 * error, a header or a URL back at us — so they get the same value-level scan the evidence gets, and
 * `screen` is the fifth: it is the one caller-typed field that is *also* part of the fingerprint, and
 * being hashed as sent is no reason to store a credential verbatim. Scanning happens before `clip` for
 * the same reason `prepareEvidence` redacts before it truncates: cutting first can leave part of a
 * token in what is kept.
 *
 * Structured identifiers (`tool`, `error_code`) are deliberately not scanned: they name platform
 * things, and rewriting one would corrupt the identity the fingerprint is built from.
 */
function scanProse(text: string): string {
  return scanForSecrets(text).value as string;
}

/**
 * Hold a field inside its limit without losing the report.
 *
 * A rejected report is worse than a long one — the report is the whole deliverable — so an over-long
 * field is cut and marked rather than refused. The marker is counted inside the limit, so a stored
 * value is never longer than its constant allows; a limit too small to hold the marker gets a plain
 * cut rather than a value longer than the limit.
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= TRUNCATED_MARKER.length) return text.slice(0, max);
  return text.slice(0, max - TRUNCATED_MARKER.length) + TRUNCATED_MARKER;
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

/**
 * What the caller sent, as a value the nullable Json column takes: no evidence is SQL NULL.
 *
 * `null` and `undefined` mean the same thing here. The wire says "no evidence" either by leaving the
 * field out or by sending `null`, and the column's `Json?` has one answer for both. Mapping only
 * `undefined` to `Prisma.DbNull` left the `null` case relying on a cast the generated client does not
 * admit — which Prisma happens to accept today, and that is a reason to write the honest value rather
 * than a reason to keep depending on the accident.
 */
function storeable(value: unknown): StoredEvidence {
  return value === undefined || value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
}

/** The serialized size of one piece of evidence — the same measurement `prepareEvidence` budgets in. */
function evidenceBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}
