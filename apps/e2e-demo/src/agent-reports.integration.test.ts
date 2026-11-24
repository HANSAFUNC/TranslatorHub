import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient, TenantPrisma } from '@localehub/database';
import { AGENT_REPORT_DETAIL_MAX, AGENT_REPORT_MAX_ISSUES, AGENT_REPORT_SUMMARY_MAX } from '@localehub/contracts';
import { writeAgentReport } from '@localehub/domain';

/**
 * Agent feedback, the write half: where `report_session` puts what an Agent said.
 *
 * No HTTP surface exists for it yet — the tool that calls this arrives in a later task — so the
 * suite drives `writeAgentReport` the way `apps/cli/src/seed.ts` drives the tenant client: an
 * organization, an actor, and the real database. What that buys over a seam is the part worth
 * pinning, because every one of them is a place where two representations meet:
 *
 *   - the wire's lowercase `ui` and snake_case `error_code` become Prisma's `UI` and `errorCode`;
 *   - the title is stored as the Agent wrote it, while only the fingerprint sees the normalised form
 *     (that is why "坐标出框了" and "坐标出框了！" are one issue and still two readable rows);
 *   - a credential pasted into free text is scrubbed, and a field over its limit is cut and marked
 *     rather than refused — the report is the deliverable;
 *   - `seenBefore` counts rows that already existed, and `occurrences` counts the ones this call
 *     merged — two different questions that a single counter would answer wrongly;
 *   - the rows carry `organization_id`, so RLS answers another organization with nothing.
 */

const runId = Date.now().toString(36);

/** The actor shape `writeAgentReport` takes, derived so this file need not import the permissions package. */
type Actor = Parameters<typeof writeAgentReport>[1];
/** Wire-shaped input: `error_code` and `sessionId` here, camelCase only once Prisma sees it. */
type ReportInput = Parameters<typeof writeAgentReport>[2];
type IssueInput = ReportInput['issues'][number];

const ISSUE: IssueInput = {
  kind: 'ui',
  tool: 'upload_screen_mockup',
  error_code: 'FRAME_OVERFLOW',
  // Deliberately not the title the first test reports: each test leaves rows behind for the ones
  // after it, and a fingerprint shared by accident would let one test's leftovers answer another's
  // question. Test 1 passes its own title.
  title: '标记点落在画布外',
  detail: 'y=4.64 的标记画到了画布外，平台的报告却写着 clean: true',
  input: { name: 'checkout', markers: [{ x: 0.06, y: 4.64 }] },
  response: { success: true, data: { report: { clean: true, findings: [] } } },
};

const issue = (over: Partial<IssueInput> = {}): IssueInput => ({ ...ISSUE, ...over });

/** A credential-shaped string, of the kind an Agent pastes back at the platform inside its prose. */
const TOKEN = 'lh_mcp_abcdefghijklmnopqrstuvwxyz012345';

const emailA = `agent-reports-a-${runId}@localehub.dev`;
const emailB = `agent-reports-b-${runId}@localehub.dev`;

let prisma: PrismaClient;
let tenant: TenantPrisma;
let actorA: Actor;
let actorB: Actor;
let organizationA = '';
let organizationB = '';
let projectId = '';

/**
 * One closing report from the first organization, with the project and summary the tool would send.
 *
 * `Object.assign` rather than a spread: `writeAgentReport` takes `sessionId` as required-but-nullable,
 * and a spread over a `Partial` widens it back to `undefined` as well.
 */
const report = (over: Partial<ReportInput> = {}) =>
  writeAgentReport(
    tenant,
    actorA,
    Object.assign({ projectId, sessionId: null, summary: `收尾：导完 12 个 key，还剩 3 屏没传（${runId}）`, issues: [] }, over),
  );

beforeAll(async () => {
  prisma = new PrismaClient();
  tenant = new TenantPrisma(prisma);

  const { hashPassword } = await import('@localehub/domain');
  const passwordHash = await hashPassword('agent-reports-password-123');
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
    const userA = await tx.user.create({ data: { email: emailA, name: 'Agent Reports A', passwordHash } });
    const userB = await tx.user.create({ data: { email: emailB, name: 'Agent Reports B', passwordHash } });
    const orgA = await tx.organization.create({
      data: { name: `Agent Reports A ${runId}`, slug: `agent-reports-a-${runId}` },
    });
    const orgB = await tx.organization.create({
      data: { name: `Agent Reports B ${runId}`, slug: `agent-reports-b-${runId}` },
    });
    await tx.membership.create({ data: { organizationId: orgA.id, userId: userA.id, role: 'ORG_OWNER' } });
    await tx.membership.create({ data: { organizationId: orgB.id, userId: userB.id, role: 'ORG_OWNER' } });
    const project = await tx.project.create({
      data: { organizationId: orgA.id, name: `Agent Reports ${runId}`, slug: `agent-reports-${runId}`, sourceLocale: 'en-US' },
      select: { id: true },
    });

    organizationA = orgA.id;
    organizationB = orgB.id;
    projectId = project.id;
    // An MCP token is what `report_session` arrives on: the organization scopes the rows, and the
    // client id is what makes a repeated `session_id` the same closing report instead of a new one.
    actorA = {
      kind: 'mcp',
      userId: userA.id,
      organizationId: orgA.id,
      orgRole: 'ORG_OWNER',
      projectRoles: {},
      scopes: [],
      mcpClientId: randomUUID(),
    };
    actorB = {
      kind: 'mcp',
      userId: userB.id,
      organizationId: orgB.id,
      orgRole: 'ORG_OWNER',
      projectRoles: {},
      scopes: [],
      mcpClientId: randomUUID(),
    };
  });
}, 60_000);

afterAll(async () => {
  if (!prisma) return;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
      // The organizations cascade into memberships, projects, reports and their issues.
      await tx.organization.deleteMany({ where: { id: { in: [organizationA, organizationB].filter(Boolean) } } });
      await tx.user.deleteMany({ where: { email: { in: [emailA, emailB] } } });
    });
  } finally {
    await prisma.$disconnect();
  }
}, 60_000);

describe('agent reports', () => {
  it('stores issues with their evidence, and counts a repeat as seen-before', async () => {
    const first = await report({
      sessionId: 's1',
      // The token sits in `detail`, not in the evidence: free text is where a credential actually
      // arrives, and it is the field a key-name filter walks straight past.
      issues: [issue({ title: '坐标出框了', detail: `平台返回里有「Authorization: Bearer ${TOKEN}」` })],
    });
    expect(first.recorded).toBe(1);
    expect(first.issues[0]!.seenBefore).toBe(0);

    const second = await report({ sessionId: 's2', issues: [issue({ title: '坐标出框了！' })] });
    // 标题只差一个句末标点：同一个指纹
    expect(second.issues[0]!.fingerprint).toBe(first.issues[0]!.fingerprint);
    expect(second.issues[0]!.seenBefore).toBe(1);

    // The row itself, not just the return value: the wire's `ui` and `error_code` are mapped at this
    // boundary, the title is stored as the Agent wrote it, and the evidence travelled intact.
    const stored = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReportIssue.findUniqueOrThrow({ where: { id: first.issues[0]!.id } }),
    );
    expect(stored).toMatchObject({
      kind: 'UI',
      status: 'OPEN',
      tool: 'upload_screen_mockup',
      errorCode: 'FRAME_OVERFLOW',
      title: '坐标出框了',
      projectId,
      fingerprint: first.issues[0]!.fingerprint,
      occurrences: 1,
    });
    expect(stored.evidenceInput).toEqual(ISSUE.input);
    expect(stored.evidenceReturn).toEqual(ISSUE.response);
    // Nothing anywhere in the row carries the credential, and the sentence it sat in is still readable.
    expect(stored.detail).toContain('[redacted]');
    expect(JSON.stringify(stored)).not.toContain(TOKEN);

    // A retry that carries the same session id is the same closing report, not a second one — that is
    // what keeps a retried call from inflating the counts.
    const retried = await report({ sessionId: 's2', issues: [issue({ title: '坐标出框了！' })] });
    expect(retried.reportId).toBe(second.reportId);
    expect(retried.issues[0]!.seenBefore).toBe(2);

    // An over-long field loses its tail, not the report: both are cut, marked, and stored inside the
    // limit the contract states.
    const long = { detail: `开头：${'长'.repeat(4000)}`, summary: '总'.repeat(3000) };
    const clipped = await report({
      sessionId: 's4',
      summary: long.summary,
      issues: [issue({ title: '超长的 detail', detail: long.detail })],
    });
    expect(clipped.recorded).toBe(1);
    const clippedRow = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReportIssue.findUniqueOrThrow({ where: { id: clipped.issues[0]!.id } }),
    );
    expect(clippedRow.detail.length).toBeLessThanOrEqual(AGENT_REPORT_DETAIL_MAX);
    expect(clippedRow.detail).toContain('…[truncated]');
    expect(clippedRow.detail.startsWith('开头：')).toBe(true);
    const clippedReport = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findUniqueOrThrow({ where: { id: clipped.reportId } }),
    );
    expect(clippedReport.summary.length).toBeLessThanOrEqual(AGENT_REPORT_SUMMARY_MAX);
    expect(clippedReport.summary).toContain('…[truncated]');
    expect(clippedReport.issueCount).toBe(1);
  }, 60_000);

  it('collapses identical issues inside one call and counts them', async () => {
    const result = await report({ sessionId: 's3', issues: [issue({}), issue({})] });
    expect(result.recorded).toBe(1);
    expect(result.issues[0]!.occurrences).toBe(2);

    // The ceiling on one call is the one thing refused rather than trimmed: keeping 20 of 30 problems
    // and saying nothing would hide exactly what the Agent went out of its way to report.
    await expect(
      report({
        sessionId: 'too-many',
        issues: Array.from({ length: AGENT_REPORT_MAX_ISSUES + 1 }, (_, index) => issue({ title: `问题 ${index}` })),
      }),
    ).rejects.toThrow(`最多 ${AGENT_REPORT_MAX_ISSUES} 条`);
    const refused = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.count({ where: { sessionId: 'too-many' } }),
    );
    expect(refused).toBe(0);
  }, 60_000);

  it('keeps one organization’s reports out of another’s reach', async () => {
    const written = await report({ sessionId: 'isolation-a', issues: [issue({ title: '第一个组织的问题' })] });
    const other = await writeAgentReport(tenant, actorB, {
      projectId: null,
      sessionId: 'isolation-b',
      summary: '第二个组织自己的一次收尾',
      issues: [issue({ title: '第二个组织自己的问题' })],
    });

    const seenByOther = await tenant.withOrganization(organizationB, (tx) => tx.agentReport.findMany({ select: { id: true } }));
    expect(seenByOther.map((row) => row.id)).toEqual([other.reportId]);
    expect(seenByOther.some((row) => row.id === written.reportId)).toBe(false);

    // And the owning organization still reads the row the other one cannot — so the answer above is
    // isolation, not a report that was never written.
    const seenByOwner = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findUnique({ where: { id: written.reportId } }),
    );
    expect(seenByOwner?.sessionId).toBe('isolation-a');
  }, 60_000);
});
