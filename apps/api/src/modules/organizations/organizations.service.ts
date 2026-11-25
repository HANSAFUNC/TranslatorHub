import { Injectable } from '@nestjs/common';
import {
  ErrorCode,
  LocaleHubError,
  Role,
  type AgentIssueKind,
  type AgentIssueStatusValue,
  type PlatformName,
} from '@localehub/contracts';
import { assertRole, isMemberManagerRole, type ActorContext } from '@localehub/permissions';
import {
  STORED_KIND,
  WIRE_KIND,
  WIRE_STATUS,
  collapseRowsByFingerprint,
  loadReportContext,
  type CollapsedGroup,
} from '@localehub/domain';
import type { Prisma } from '@localehub/database';
import { PrismaService } from '../../common/prisma.service';
import { AuditService } from '../../common/audit.service';

/**
 * Organization-level settings.
 *
 * Only policies that change what the platform will let an agent do to a repository live here.
 * Today that is `allowDraftApply`: whether `include_drafts=true` may pull unapproved text into a
 * repository, replacing approved copy. The delivery spec allows that path but treats it as an
 * explicit, risky opt-in, so it is off until an organization turns it on.
 */
export interface AuditEntry {
  id: string;
  action: string;
  actorType: string;
  actor: { id: string; email: string; name: string } | null;
  /**
   * The token an agent acted with, when one did.
   *
   * `actor` alone is misleading for MCP rows: it names the person who issued the token, so a
   * forty-key import by a CI job reads exactly like that person doing it by hand. The name is what
   * an operator needs to find and revoke the right credential.
   */
  mcpClient: { id: string; name: string; tokenPrefix: string; revokedAt: string | null } | null;
  resourceType: string;
  resourceId: string | null;
  projectId: string | null;
  metadata: Record<string, unknown>;
  requestId: string | null;
  createdAt: string;
}

/** One fingerprint as the organization that filed it reads it: its agents' reports, collapsed. */
export interface AgentFeedbackItem {
  fingerprint: string;
  /** The wire's lowercase `ui` / `omission`, the same spelling the MCP tool hands a maintainer. */
  kind: AgentIssueKind;
  /** The newest row's status — what the group is *now*; the counts below are its history. */
  status: AgentIssueStatusValue;
  tool: string;
  errorCode: string | null;
  title: string;
  /**
   * The newest sighting's own words, with that same sighting's evidence behind them.
   *
   * Named the way the platform-wide read names it, so a maintainer who has just read a group out of
   * the MCP tool finds the same fields on the page: same group, same shape, different reach.
   */
  sampleDetail: string;
  screen: string | null;
  /** The end the newest sighting was on, when its caller named one. Never part of the fingerprint. */
  platform: PlatformName | null;
  /** The project's name, so the page shows "高研院iOS 工程" rather than a uuid. */
  projectName: string | null;
  /**
   * Which credential filed the newest sighting: the MCP client's own name and the prefix of the token
   * it was issued on.
   *
   * From the token, not from anything the Agent said about itself — the audit trail makes the same
   * argument about the actor. An organization admin reading its own feedback can therefore see which
   * of its own tokens filed a report, which is what makes "去问那个 Agent" actionable.
   */
  reporter: { name: string; tokenPrefix: string } | null;
  severity: string | null;
  /** Sightings summed over the group's rows: each row counts the wire issues it collapsed itself. */
  occurrences: number;
  openCount: number;
  fixedCount: number;
  lastSeenAt: string;
  /** The wrap-up of the report the newest sighting came in on: what the Agent was doing. */
  summary: string;
  reportId: string;
  sessionId: string | null;
  evidenceInput: unknown;
  evidenceReturn: unknown;
  /** Triage's answer, when the platform left one — it lands on every row of the fingerprint. */
  resolvedNote: string | null;
}

/** What the page fetches in one call: the groups, plus the organization's own totals. */
export interface AgentFeedbackRead {
  items: AgentFeedbackItem[];
  /**
   * Issue rows per status, plus how many wrap-ups ever arrived.
   *
   * Counted over rows rather than groups so the three add up to the organization's sightings and
   * never overlap: a group can be fixed in one sighting and open in the next (that is the whole
   * reason `openCount`/`fixedCount` sit on each item), and a group-shaped total would count it
   * twice.
   *
   * Describing what is being looked at rather than what was asked for: the `status` filter does
   * not narrow these (a reader picks a status *from* them) and neither does `limit`, while `kind`
   * does — the three count the same rows the list is built from. `reports` is the organization's
   * wrap-ups, which is a fact about the sessions rather than about any group.
   */
  counts: { open: number; fixed: number; wontfix: number; reports: number };
}

/** What a caller may narrow the read to. `all` is the page's 全部; the tool's own default is `open`. */
export interface AgentFeedbackFilters {
  status?: AgentIssueStatusValue | 'all';
  kind?: AgentIssueKind | 'all';
  /**
   * The end to show, or `all`.
   *
   * Filtered in memory rather than in the `where`, for the same reason `kind` is narrowed in the
   * `where` and `status` is not: an issue *without* an end is still an issue, and a `where` on a
   * nullable column quietly drops every row filed before callers could say — which is every row this
   * column has today. `all` is the honest default; naming an end is asking for that end only.
   */
  platform?: PlatformName | 'all';
  limit?: number;
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async get(actor: ActorContext) {
    const organization = await this.prisma.withOrganization(actor.organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: actor.organizationId } }),
    );
    if (!organization) throw new LocaleHubError(ErrorCode.NOT_FOUND, 'Organization not found', 404);
    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      allowDraftApply: organization.allowDraftApply,
      createdAt: organization.createdAt,
    };
  }

  /**
   * Organization-level audit trail.
   *
   * Member changes (create, role update, removal, suspension, password reset) were already being
   * written to `audit_logs`, but the only reader was project-scoped, so "who promoted whom" had
   * no answer anywhere in the product. Requires an admin: the trail names people and their roles.
   */
  async listAudit(
    actor: ActorContext,
    options: { action?: string; actorType?: 'user' | 'mcp' | 'system'; limit?: number } = {},
  ): Promise<AuditEntry[]> {
    if (!isMemberManagerRole(actor.orgRole) && !actor.isPlatformAdmin) {
      throw new LocaleHubError(
        ErrorCode.ROLE_INSUFFICIENT,
        'Organization admin or owner is required to read the audit trail',
        403,
      );
    }
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    return this.prisma.tenant.withOrganization(actor.organizationId, async (tx) => {
      const rows = await tx.auditLog.findMany({
        where: {
          ...(options.action ? { action: { startsWith: options.action } } : {}),
          ...(options.actorType ? { actorType: options.actorType } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
      // Actor names come from an id list the RLS-scoped query above produced; `users` carries no
      // row-level policy of its own (see UsersService for the same reasoning).
      const actorIds = [...new Set(rows.map((row) => row.actorId).filter((id): id is string => Boolean(id)))];
      const actors = actorIds.length
        ? await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, email: true, name: true } })
        : [];
      const byId = new Map(actors.map((user) => [user.id, user]));

      // Same reasoning as `actors`: the ids come from the scoped query above, and `mcp_clients`
      // carries its own row-level policy that would otherwise hide the row from an admin reading
      // their own organization's trail.
      const clientIds = [
        ...new Set(rows.map((row) => row.mcpClientId).filter((id): id is string => Boolean(id))),
      ];
      const clients = clientIds.length
        ? await tx.mcpClient.findMany({
            where: { id: { in: clientIds } },
            select: { id: true, name: true, tokenPrefix: true, revokedAt: true },
          })
        : [];
      const clientById = new Map(clients.map((client) => [client.id, client]));

      return rows.map((row) => ({
        id: row.id,
        action: row.action,
        actorType: row.actorType,
        actor: row.actorId ? (byId.get(row.actorId) ?? null) : null,
        mcpClient: (() => {
          const client = row.mcpClientId ? clientById.get(row.mcpClientId) : undefined;
          if (!client) return null;
          return {
            id: client.id,
            name: client.name,
            tokenPrefix: client.tokenPrefix,
            revokedAt: client.revokedAt ? client.revokedAt.toISOString() : null,
          };
        })(),
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        projectId: row.projectId,
        metadata: row.metadata as Record<string, unknown>,
        requestId: row.requestId,
        createdAt: row.createdAt.toISOString(),
      }));
    });
  }

  /**
   * The organization's own agent feedback, one line per fingerprint — the read behind the page.
   *
   * Deliberately not `listAgentReports` from `@localehub/domain`: that one answers every
   * organization at once and is gated on the platform flag because it does. Here
   * `withOrganization` pins RLS to the caller's own organization, which is the entire point of a
   * second read — an organization reads what its own agents filed, and nothing else. The gate
   * matches the audit trail beside it (`assertRole(actor, '', ORG_ADMIN)`, the organization role
   * being the only one that counts when no project is involved): both show an organization-wide
   * view of raw work, and this one hands back the verbatim tool payloads an agent sent.
   *
   * Read-only, and that is the design rather than the current state. Marking a group fixed closes
   * the *fingerprint* for every organization that hit the same wall, so it belongs to the
   * platform-side MCP tool `update_agent_report` and its staff gate — there is deliberately no
   * endpoint here that changes a status, and adding one would let a tenant close a platform defect
   * for everybody else.
   */
  async listAgentFeedback(actor: ActorContext, filters: AgentFeedbackFilters = {}): Promise<AgentFeedbackRead> {
    assertRole(actor, '', Role.ORG_ADMIN);
    const status = filters.status ?? 'open';
    const kind = filters.kind ?? 'all';
    const platform = filters.platform ?? 'all';
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);

    return this.prisma.tenant.withOrganization(actor.organizationId, async (tx) => {
      const rows = await tx.agentReportIssue.findMany({
        // `kind` is hashed into the fingerprint itself, so narrowing by it cannot split a group;
        // `status` is not, which is why it filters whole groups below instead of rows here.
        where: kind === 'all' ? {} : { kind: STORED_KIND[kind] },
        // Oldest first, so each later row overwrites the sample fields: the line a reader gets
        // carries the newest sighting's words, evidence, status and report. The read is not
        // row-limited — a `take` on rows would silently shrink the counters that are the point of
        // the grouping — so `limit` bounds groups after the fact, exactly as the tool does.
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: { report: { select: { id: true, summary: true, sessionId: true, mcpClientId: true } } },
      });
      // The names behind the ids — which token filed it, which project it was seen in — resolved in
      // this same transaction, from ids the RLS-scoped query above produced.
      const context = await loadReportContext(tx, rows);

      // Per-status counts come from the rows just read; a wrap-up is counted once whatever it
      // carried, so that one is its own query. Both are scoped by RLS, not by a `where` clause.
      const counts: AgentFeedbackRead['counts'] = { open: 0, fixed: 0, wontfix: 0, reports: await tx.agentReport.count() };
      for (const row of rows) counts[WIRE_STATUS[row.status]] += 1;

      const items = collapseFeedbackRows(rows, context)
        .filter((group) => status === 'all' || group.counts[status] > 0)
        .filter((group) => platform === 'all' || group.item.platform === platform)
        // The maintenance tool's order, exactly: most-hit first, then most recently seen — so the
        // page and the tool tell the same story about the same rows, and a tie resolves the same
        // way on both sides.
        .sort((a, b) => b.item.occurrences - a.item.occurrences || b.item.lastSeenAt.getTime() - a.item.lastSeenAt.getTime())
        .slice(0, limit)
        // The clock leaves as an ISO string, because this is JSON on the wire; the `Date` above is
        // only there for the comparison.
        .map((group) => ({ ...group.item, lastSeenAt: group.item.lastSeenAt.toISOString() }));

      return { items, counts };
    });
  }

  async updateSettings(actor: ActorContext, input: { allowDraftApply?: boolean }) {
    if (actor.orgRole !== Role.ORG_OWNER && actor.orgRole !== Role.ORG_ADMIN && !actor.isPlatformAdmin) {
      throw new LocaleHubError(
        ErrorCode.ROLE_INSUFFICIENT,
        'Only organization owners and admins can change organization settings',
        403,
      );
    }
    const organization = await this.prisma.withOrganization(actor.organizationId, (tx) =>
      tx.organization.update({
        where: { id: actor.organizationId },
        data: { ...(input.allowDraftApply === undefined ? {} : { allowDraftApply: input.allowDraftApply }) },
      }),
    );
    await this.audit.record({
      organizationId: actor.organizationId,
      actorId: actor.userId,
      actorType: actor.actorType,
      action: 'organization.settings.update',
      resourceType: 'organization',
      resourceId: organization.id,
      metadata: { allowDraftApply: organization.allowDraftApply },
    });
    return { id: organization.id, name: organization.name, allowDraftApply: organization.allowDraftApply };
  }

  /**
   * Reject a request that would pull unapproved translations when the organization has not opted
   * in. Enforced on the platform rather than in the client: the CLI runs on a developer
   * machine and must not be the thing deciding what a policy allows.
   */
  async assertDraftApplyAllowed(actor: ActorContext): Promise<void> {
    const organization = await this.prisma.withOrganization(actor.organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: actor.organizationId }, select: { allowDraftApply: true } }),
    );
    if (organization?.allowDraftApply) return;
    throw new LocaleHubError(
      ErrorCode.POLICY_VIOLATION,
      'This organization does not allow applying unapproved drafts. An organization owner can enable "allow draft apply" in organization settings.',
      403,
      { policy: 'allowDraftApply' },
    );
  }
}

/* ------------------------------------------------------------------ agent feedback */

/** The rows this read joins in: the issue, plus the wrap-up of the report that carried it. */
type FeedbackRow = Prisma.AgentReportIssueGetPayload<{
  include: { report: { select: { id: true; summary: true; sessionId: true; mcpClientId: true } } };
}>;

/**
 * The item before its clock is formatted.
 *
 * `lastSeenAt` is a `Date` at this stage and an ISO string in `AgentFeedbackItem`, so the sort in
 * `listAgentFeedback` compares clocks rather than formatted text; the method formats it last.
 */
type FeedbackGroupItem = Omit<AgentFeedbackItem, 'lastSeenAt'> & { lastSeenAt: Date };

/**
 * The organization's line for one group: the columns `AgentFeedbackItem` carries, taken from the
 * sample the shared grouping picked.
 *
 * The grouping itself — which row becomes the sample, how `occurrences` and the per-status counters
 * add up — is `collapseRowsByFingerprint`'s, imported from the domain module the MCP tool reads
 * through, and not a second implementation of it here: the page and the tool have to agree on what
 * one group is, and two copies of that rule is one copy that gets updated. The enum spelling is
 * imported for the same reason, so this read speaks the wire's lowercase `ui`/`open` exactly as the
 * tool does.
 */
function collapseFeedbackRows(
  rows: readonly FeedbackRow[],
  context: Awaited<ReturnType<typeof loadReportContext>>,
): CollapsedGroup<FeedbackRow, FeedbackGroupItem>[] {
  return collapseRowsByFingerprint(rows, (sample, occurrences, counts) => ({
    fingerprint: sample.fingerprint,
    kind: WIRE_KIND[sample.kind],
    status: WIRE_STATUS[sample.status],
    tool: sample.tool,
    errorCode: sample.errorCode,
    title: sample.title,
    sampleDetail: sample.detail,
    screen: sample.screen,
    platform: sample.platform,
    projectName: sample.projectId === null ? null : (context.projects.get(sample.projectId) ?? null),
    reporter:
      sample.report.mcpClientId === null ? null : (context.clients.get(sample.report.mcpClientId) ?? null),
    severity: sample.severity,
    occurrences,
    openCount: counts.open,
    fixedCount: counts.fixed,
    lastSeenAt: sample.createdAt,
    // From the sample's own report, so the wrap-up beside the words is the one that belongs to
    // them: a session's second sighting should not be explained by its first summary.
    summary: sample.report.summary,
    reportId: sample.report.id,
    sessionId: sample.report.sessionId,
    evidenceInput: sample.evidenceInput,
    evidenceReturn: sample.evidenceReturn,
    resolvedNote: sample.resolvedNote,
  }));
}
