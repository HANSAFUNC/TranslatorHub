import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PrismaClient, TenantPrisma } from '@localehub/database';
import {
  AGENT_REPORT_CODE_MAX,
  AGENT_REPORT_DETAIL_MAX,
  AGENT_REPORT_MAX_ISSUES,
  AGENT_REPORT_SUMMARY_MAX,
  DEFAULT_MCP_SCOPES,
} from '@localehub/contracts';
import { listAgentReports, setAgentReportStatus, writeAgentReport } from '@localehub/domain';
import { ensureApi, ensureRemoteMcp, type ApiHandle } from './api-harness';

/**
 * Agent feedback: where `report_session` puts what an Agent said, and how the platform team reads it
 * back.
 *
 * Two halves, and they answer different questions. The first drives the domain — an organization, an
 * actor, and the real database — which is where the storage rules live and where a seam would hide
 * them. The second drives the *tools* through a real MCP client over Streamable HTTP, which is the
 * only way to see what this feature actually is: an Agent, holding a token it was not given
 * deliberately, telling the platform where the platform got in its way.
 *
 * The domain half pins, one at a time, the places where two representations meet:
 *
 *   - the wire's lowercase `ui` and snake_case `error_code` become Prisma's `UI` and `errorCode`, in
 *     both directions;
 *   - the title is stored as the Agent wrote it, while only the fingerprint sees the normalised form
 *     (that is why "坐标出框了" and "坐标出框了！" are one issue and still two readable rows);
 *   - a credential pasted into free text is scrubbed, and a field over its limit is cut and marked
 *     rather than refused — the report is the deliverable;
 *   - `seenBefore` counts rows that already existed, and `occurrences` counts the ones this call
 *     merged — two different questions that a single counter would answer wrongly;
 *   - the rows carry `organization_id`, so RLS answers another organization with nothing;
 *   - the maintenance read is the one thing here that is *not* tenant-scoped: it answers with every
 *     organization's rows behind a platform-staff gate, and the test that refuses an ordinary owner
 *     is the test that keeps the RLS bypass from being a capability anyone holds.
 *
 * The second half pins what only a real call can show: that the token an Agent already has is enough
 * to file a report and not enough to read the queue, that the project allowlist still binds when the
 * report names a project, and that the seventh report in a minute is refused with a delay the caller
 * can act on.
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
/** The same person as `actorA`, with the one flag a maintenance read is gated on. */
let platformActor: Actor;
/** The same organization, reached by an interactive actor rather than an MCP token. */
let userActor: Actor;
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

/**
 * The maintenance read, called the way the tool will call it.
 *
 * The actor is spelled out at every call site rather than defaulted away, because which actor is
 * asking is the whole subject of one of the tests below.
 */
const listReports = (over: { actor?: Actor } & Parameters<typeof listAgentReports>[2] = {}) =>
  listAgentReports(tenant, over.actor ?? platformActor, { status: over.status, kind: over.kind, limit: over.limit });

/** One fingerprint's rows, read by the organization that owns them — the tenant's own view of them. */
const rowsFor = (organizationId: string, fingerprint: string) =>
  tenant.withOrganization(organizationId, (tx) => tx.agentReportIssue.findMany({ where: { fingerprint } }));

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
    // Derived from `actorA` on purpose: the refusal test below is only meaningful if the refused
    // actor differs from the allowed one by the flag and by nothing else.
    platformActor = { ...actorA, isPlatformAdmin: true };
    userActor = { ...actorA, kind: 'user', mcpClientId: undefined };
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
    expect(clippedReport).toMatchObject({ actorType: 'mcp', issueCount: 1 });

    // Four prose fields, one ledger: `summary`, `title`, `detail` and `severity` are all free text, so
    // a credential pasted into any of them is scrubbed before it becomes a column. A scan that knew
    // only about `detail` would look like a fix and be half of one — read the rows back, not the
    // return value.
    const prose = await report({
      sessionId: 's5',
      summary: `收尾里粘了 Authorization: Bearer ${TOKEN}`,
      issues: [
        issue({
          title: `标题里也有 Authorization: Bearer ${TOKEN}`,
          detail: `细节里同样有 Authorization: Bearer ${TOKEN}`,
          severity: `严重度里还是 Authorization: Bearer ${TOKEN}`,
        }),
      ],
    });
    const proseRow = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReportIssue.findUniqueOrThrow({ where: { id: prose.issues[0]!.id } }),
    );
    const proseReport = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findUniqueOrThrow({ where: { id: prose.reportId } }),
    );
    for (const text of [proseReport.summary, proseRow.title, proseRow.detail]) {
      expect(text).toContain('[redacted]');
      expect(text).not.toContain(TOKEN);
    }
    // `severity` on its own and last: it is the one prose field the wire does not type (the spec's
    // `blocker | friction | nit` is a shape the tool schema will enforce, not one this column
    // promises), and it was the field going in unscanned.
    expect(proseRow.severity).toContain('[redacted]');
    expect(proseRow.severity).not.toContain(TOKEN);

    // An explicit `null` from the wire is no evidence, exactly like an absent one: the write path
    // normalises it to the column's SQL NULL rather than passing a plain `null` through a cast the
    // generated client's types do not admit. And `severity` is held to a ceiling like every other
    // field — the smallest one the contract states, because a longer label is a caller bug rather than
    // a long label.
    const bare = await report({
      sessionId: 's6',
      issues: [issue({ title: '没有证据的一条', severity: 'x'.repeat(200), input: null, response: null })],
    });
    const bareRow = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReportIssue.findUniqueOrThrow({ where: { id: bare.issues[0]!.id } }),
    );
    expect(bareRow.evidenceInput).toBeNull();
    expect(bareRow.evidenceReturn).toBeNull();
    expect(bareRow.severity!.length).toBeLessThanOrEqual(AGENT_REPORT_CODE_MAX);
    expect(bareRow.severity).toContain('…[truncated]');

    // An optional field the wire sends as an explicit `null` is the same as one it left out. Agents
    // emit `null` for what they are not filling in — that is the shape `report_session` actually meets,
    // not a corner — and a `null` that reached `clip` would throw on `text.length` and take the whole
    // report with it. So the call has to succeed and the columns have to come back NULL. `screen` rides
    // along as the fourth optional text field on the wire.
    const explicitNulls = await report({
      sessionId: 's8',
      issues: [issue({ title: '可选字段都是 null', error_code: null, severity: null, screen: null })],
    });
    expect(explicitNulls.recorded).toBe(1);
    const explicitRow = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReportIssue.findUniqueOrThrow({ where: { id: explicitNulls.issues[0]!.id } }),
    );
    expect(explicitRow).toMatchObject({ errorCode: null, severity: null, screen: null });

    // The report row says who filed it. `writeAgentReport` reached over MCP is the common case, but
    // "common" is not "only": a report from an interactive actor says `user` instead of leaning on the
    // column's `mcp` default.
    const asUser = await writeAgentReport(tenant, userActor, {
      projectId: null,
      sessionId: 's7',
      summary: '一个用户身份的收尾',
      issues: [],
    });
    const userReport = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findUniqueOrThrow({ where: { id: asUser.reportId } }),
    );
    expect(userReport.actorType).toBe('user');
  }, 60_000);

  it('collapses identical issues inside one call and counts them', async () => {
    const result = await report({ sessionId: 's3', issues: [issue({}), issue({})] });
    expect(result.recorded).toBe(1);
    expect(result.issues[0]!.occurrences).toBe(2);

    // The count has to reach the column, not only the response: the response is this call's own
    // arithmetic, and the read sums what is on disk. A `2` that lived only in the response would make
    // every group's count equal its row count — the collapse invisible to the one reader who has to
    // see it, and `AgentReportListItem.occurrences`'s own docstring a lie.
    const stored = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReportIssue.findUniqueOrThrow({ where: { id: result.issues[0]!.id } }),
    );
    expect(stored.occurrences).toBe(2);

    // The same group, read the way triage reads it: one row, two sightings. `openCount` counts rows,
    // so the two counters disagreeing here is the fact that makes a collapse visible at all.
    const collapsed = (await listReports({})).filter((row) => row.fingerprint === result.issues[0]!.fingerprint);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]).toMatchObject({ occurrences: 2, openCount: 1, fixedCount: 0 });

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

  it('answers with the newest sighting’s wrap-up, not just its words', async () => {
    // A title of this run's own, and two summaries that cannot be confused with each other: the point
    // is that the line a maintainer reads arrives with the sentence the Agent wrote about what it was
    // doing — the context the summary is required for — and that it is the *newest* one.
    const title = `收尾要跟着问题一起回来 ${runId}`;
    const summaries = [`第一次：导到一半撞上了（${runId}）`, `第二次：这次走完了（${runId}）`];
    const first = await report({ sessionId: 'w1', summary: summaries[0], issues: [issue({ title, detail: '第一次撞上' })] });
    const second = await report({ sessionId: 'w2', summary: summaries[1], issues: [issue({ title, detail: '第二次撞上' })] });
    const fingerprint = second.issues[0]!.fingerprint;
    expect(first.issues[0]!.fingerprint).toBe(fingerprint);

    // Rows and reports read out of the database, not out of the two write responses. Which sighting is
    // the newest is decided the way the read decides it — `(createdAt, id)` — because `created_at` is a
    // millisecond column and two sightings can share one.
    const rows = await tenant.withOrganization(organizationA, (tx) => tx.agentReportIssue.findMany({ where: { fingerprint } }));
    expect(rows).toHaveLength(2);
    const reports = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findMany({ where: { id: { in: rows.map((row) => row.reportId) } } }),
    );
    // Both wrap-ups are really in the database and they differ, so the answer below can only be
    // right by picking one of them — and it has to be the one the newest row names.
    expect(new Set(reports.map((row) => row.summary))).toEqual(new Set(summaries));
    const byId = new Map(reports.map((row) => [row.id, row]));
    const newest = [...rows].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1),
    ).at(-1)!;

    const found = (await listReports({})).filter((row) => row.fingerprint === fingerprint);
    expect(found).toHaveLength(1);
    expect(found[0]!.summary).toBe(byId.get(newest.reportId)!.summary);
    expect(found[0]!.reportId).toBe(newest.reportId);
    expect(found[0]!.sessionId).toBe(byId.get(newest.reportId)!.sessionId);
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

  it('refuses the maintenance reads to anyone who is not platform staff', async () => {
    // The brief's `regularActor`: an organization's own ORG_OWNER token, with no platform flag. Every
    // other guard in this repository would let this actor through; the one that matters here reads a
    // single flag, inside `withPlatformStaff`, where a caller cannot forget it.
    const regularActor = actorA;
    const written = await report({ sessionId: 'gate', issues: [issue({ title: '闸门用例的问题' })] });
    const fingerprint = written.issues[0]!.fingerprint;

    await expect(listReports({ actor: regularActor })).rejects.toThrow(/只有平台侧/);
    await expect(
      setAgentReportStatus(tenant, regularActor, { fingerprint, status: 'fixed', note: '不该生效的一句' }),
    ).rejects.toThrow(/只有平台侧/);

    // Refused before the transaction opened, so nothing moved: the row is still open, and still has
    // no note — "拒绝" means the write did not happen, not that it happened and was rolled back late.
    const [row] = await rowsFor(organizationA, fingerprint);
    expect(row).toMatchObject({ status: 'OPEN', resolvedNote: null });

    // And the difference is the flag, not the query: with it set, the same read hands back a group from
    // an organization this actor is not a member of at all — a row only the bypass can reach. Written
    // here rather than borrowed from the isolation test, so this answer does not depend on the order
    // the tests happen to run in.
    const inOtherOrg = await writeAgentReport(tenant, actorB, {
      projectId: null,
      sessionId: 'gate-other',
      summary: '另一个组织的收尾',
      issues: [issue({ title: `闸门用例：别的组织 ${runId}` })],
    });
    const asStaff = await listReports({});
    const foreign = asStaff.filter((group) => group.fingerprint === inOtherOrg.issues[0]!.fingerprint);
    expect(foreign).toHaveLength(1);
    expect(foreign[0]!.organizationId).toBe(organizationB);

    // Most-hit first, and `limit` cuts that ordered list rather than a slice of whatever came back.
    const counts = asStaff.map((group) => group.occurrences);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    const top = await listReports({ limit: 1 });
    expect(top).toHaveLength(1);
    expect(top[0]!.occurrences).toBe(Math.max(...counts));
  }, 60_000);

  it('groups by fingerprint, counts recurrence after a fix, and marks the whole group', async () => {
    // A title of this run's own. The point of the fingerprint is that it is shared, so a title that
    // could already exist would let the rows the tests above leave behind answer this test's question.
    const title = `平台侧 triage ${runId}`;
    const first = await report({ sessionId: 'triage-1', issues: [issue({ title, detail: '第一次撞上：画布外的标记' })] });
    const second = await report({ sessionId: 'triage-2', issues: [issue({ title, detail: '第二次撞上：另一台机器' })] });
    const fingerprint = first.issues[0]!.fingerprint;
    expect(second.issues[0]!.fingerprint).toBe(fingerprint);

    // The same wall in a second organization: one line to triage, not one per tenant. This is the read
    // `withoutTenantScope` exists for — a single transaction that can see both organizations' rows.
    const elsewhere = await writeAgentReport(tenant, actorB, {
      projectId: null,
      sessionId: 'triage-b',
      summary: '第二个组织的收尾',
      issues: [issue({ title, detail: '第二个组织也撞上了' })],
    });
    expect(elsewhere.issues[0]!.fingerprint).toBe(fingerprint);

    const rows = [...(await rowsFor(organizationA, fingerprint)), ...(await rowsFor(organizationB, fingerprint))];
    expect(rows).toHaveLength(3);

    const found = (await listReports({})).filter((group) => group.fingerprint === fingerprint);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: 'ui',
      tool: 'upload_screen_mockup',
      errorCode: 'FRAME_OVERFLOW',
      screen: null,
      title,
      occurrences: 3,
      openCount: 3,
      fixedCount: 0,
      evidenceInput: ISSUE.input,
      evidenceReturn: ISSUE.response,
    });
    // The sample is the newest sighting, so the row it is drawn from is the newest row — asserted
    // against every row that could be it, because `created_at` is a millisecond column and two
    // sightings can share one.
    const newest = Math.max(...rows.map((row) => row.createdAt.getTime()));
    const atNewest = rows.filter((row) => row.createdAt.getTime() === newest);
    expect(found[0]!.lastSeenAt.getTime()).toBe(newest);
    expect(atNewest.map((row) => row.detail)).toContain(found[0]!.sampleDetail);
    expect(atNewest.map((row) => row.organizationId)).toContain(found[0]!.organizationId);
    expect(atNewest.map((row) => row.projectId)).toContain(found[0]!.projectId);

    // Marking the group marks every row of the fingerprint — in both organizations, in one statement.
    // That is exactly what the platform-staff gate is protecting: this write is not scoped to the
    // caller's organization, and no tenant can reach it.
    const note = `已在 T5 修掉画布裁剪；顺手把日志里的 Authorization: Bearer ${TOKEN} 也清了`;
    const marked = await setAgentReportStatus(tenant, platformActor, { fingerprint, status: 'fixed', note });
    expect(marked.updated).toBe(3);

    const fixed = await rowsFor(organizationA, fingerprint);
    expect(fixed.map((row) => row.status)).toEqual(['FIXED', 'FIXED']);
    // The note lands on every row of the group, identically, and is prose a person wrote for the next
    // reader — so it is scrubbed like the Agent's prose, and the words around the credential survive.
    expect(new Set(fixed.map((row) => row.resolvedNote)).size).toBe(1);
    const storedNote = fixed[0]!.resolvedNote!;
    expect(storedNote).toContain('画布裁剪');
    expect(storedNote).toContain('[redacted]');
    expect(storedNote).not.toContain(TOKEN);

    // A fix applies to what was reported, not to what is reported next: the next sighting is a new open
    // row and the fixed rows stay fixed — recurrence is the signal, not noise.
    const again = await report({ sessionId: 'triage-3', issues: [issue({ title, detail: '修好之后又撞上了' })] });
    // `seenBefore` counts rows in *this* organization, so it says 2 where the platform-wide read below
    // says 4: the write side answers "did this tenant's Agents hit it before", the maintenance read
    // asks the wider question.
    expect(again.issues[0]!.seenBefore).toBe(2);

    const after = await rowsFor(organizationA, fingerprint);
    expect(after.map((row) => row.status).sort()).toEqual(['FIXED', 'FIXED', 'OPEN']);
    expect(after.filter((row) => row.status === 'OPEN')[0]!.resolvedNote).toBeNull();

    // Default read (open only): the group is back, with both halves of its history beside it. Three
    // fixed rows, not two — the group is the fingerprint's, so the other organization's row counts too.
    const openNow = (await listReports({})).find((group) => group.fingerprint === fingerprint);
    expect(openNow).toMatchObject({ occurrences: 4, openCount: 1, fixedCount: 3 });
    // `status` decides which groups come back, never which of a group's rows are counted — otherwise
    // the "已修 2 / 又有 1" this read exists to show would come back as "又有 1" and 0.
    const fixedNow = (await listReports({ status: 'fixed' })).filter((group) => group.fingerprint === fingerprint);
    expect(fixedNow).toHaveLength(1);
    expect(fixedNow[0]).toMatchObject({ occurrences: 4, openCount: 1, fixedCount: 3 });
    expect((await listReports({ status: 'wontfix' })).some((group) => group.fingerprint === fingerprint)).toBe(false);
    expect((await listReports({ kind: 'omission' })).some((group) => group.fingerprint === fingerprint)).toBe(false);

    // Declining a group needs no note, and the wire says that with an explicit `null` rather than by
    // leaving the field out: the call succeeds, and the note column is SQL NULL on every row it touched
    // — the note the group had is gone, which is what "declined without a note" means.
    const declined = await setAgentReportStatus(tenant, platformActor, { fingerprint, status: 'wontfix', note: null });
    expect(declined.updated).toBe(4);
    const declinedRows = await rowsFor(organizationA, fingerprint);
    expect(declinedRows.map((row) => row.resolvedNote)).toEqual([null, null, null]);
    expect(declinedRows.map((row) => row.status)).toEqual(['WONTFIX', 'WONTFIX', 'WONTFIX']);
  }, 60_000);
});

/* ------------------------------------------------------------ the loop, over MCP */

const ROOT = resolve(__dirname, '../../..');
const API_BASE = process.env.LOCALEHUB_API_URL ?? 'http://localhost:3001/api/v1';
/** A port of its own, so this suite never talks to a server it did not start. */
const MCP_PORT = 3035;
const PASSWORD = 'agent-reports-password-123';
const STAFF_EMAIL = `agent-reports-staff-${runId}@localehub.dev`;

/**
 * The platform's own default scope set, unchanged.
 *
 * The point of the first test below is what this list does **not** contain: no `translation.write`,
 * no `glossary.write`, no `translation.review`. `report_session` is the one write in the registry
 * with no scope of its own — a scope the default token lacks would silence exactly the Agent that
 * hit the wall — so a token nobody customized can file a report while the same token is refused on
 * every other write here.
 */
const DEFAULT_SCOPES = DEFAULT_MCP_SCOPES;

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: { code?: string; message?: string; requestId?: string };
}

/** The API, for the two things MCP cannot do: log in, and mint a token. */
async function httpCall<T>(
  path: string,
  options: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: Envelope<T> }> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Envelope<T>) : { success: false } };
}

/** The MCP result payload, unwrapped from the content block. */
function mcpPayload<T>(result: unknown): T {
  const blocks = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  const block = blocks[0];
  return JSON.parse(block && block.type === 'text' && block.text ? block.text : '{}') as T;
}

function mcpTransport(token: string): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${MCP_PORT}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
}

/**
 * One issue in the tool's own shape — with the `null`s an Agent's template produces.
 *
 * `screen` and `severity` are deliberately explicit nulls rather than absent keys: that is what a
 * caller that fills its JSON from a template sends, and a schema that admitted them while the tool
 * dropped them (or the domain choked on them) is the failure this pins. `input` and `response` are
 * the evidence, verbatim, which is the only part of a report the maintainer can reproduce from.
 */
const wireIssue = (title: string) => ({
  kind: 'ui' as const,
  tool: 'upload_screen_mockup',
  title,
  detail: 'y=4.64 的标记画到了画布外，平台的报告却写着 clean: true',
  error_code: 'FRAME_OVERFLOW',
  input: { name: 'checkout', markers: [{ x: 0.06, y: 4.64 }] },
  response: { success: true, data: { report: { clean: true, findings: [] } } },
  screen: null,
  severity: null,
});

/** Mint a token over REST, the way the developers page does. */
async function issueToken(sessionToken: string, name: string, body: Record<string, unknown>): Promise<string> {
  const issued = await httpCall<{ token: string }>('/mcp-tokens', {
    method: 'POST',
    token: sessionToken,
    body: { name, expiresInDays: 1, ...body },
  });
  expect(issued.status, JSON.stringify(issued.body.error)).toBe(201);
  return issued.body.data!.token;
}

/**
 * The three tools, called the way an Agent calls them.
 *
 * Every client here is a real MCP client over Streamable HTTP against a server this suite started,
 * because the wiring between `define(...)` and what a caller receives is not visible from inside the
 * process: the tool's own text, the scope check the wrapper makes, and the shape the error takes
 * (`{ error: { code, message } }`, with `details` dropped) are all facts about the wire.
 */
describe('agent feedback, over the real MCP client', () => {
  let api: ApiHandle | null = null;
  let mcp: ApiHandle | null = null;
  let sessionToken = '';
  /** The ordinary token: what its absence of scopes is supposed to make possible. */
  let ordinary: Client | null = null;
  /** The same organization seen by an account with the platform flag, which is the only difference. */
  let staff: Client | null = null;
  /** Bound to `projectId`, so the allowlist has something to refuse. */
  let bound: Client | null = null;
  /** Its own bucket: the limit test spends a whole minute of it. */
  let limited: Client | null = null;

  const connect = async (token: string): Promise<Client> => {
    const client = new Client({ name: 'agent-reports-suite', version: '0.0.0' });
    await client.connect(mcpTransport(token));
    return client;
  };

  beforeAll(async () => {
    api = await ensureApi(API_BASE, { root: ROOT });

    const login = await httpCall<{ token: string }>('/auth/login', {
      method: 'POST',
      body: { email: emailA, password: PASSWORD },
    });
    sessionToken = login.body.data!.token;

    // The platform-staff half of the loop. Created here rather than borrowed from the domain block
    // above, because the thing under test is that the *token* carries the flag: `isPlatformAdmin` is
    // read off the user row when a request authenticates, so proving it travels needs both.
    const { hashPassword } = await import('@localehub/domain');
    const passwordHash = await hashPassword(PASSWORD);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
      const account = await tx.user.create({
        data: { email: STAFF_EMAIL, name: 'Agent Reports Staff', passwordHash, isPlatformAdmin: true },
      });
      await tx.membership.create({ data: { organizationId: organizationA, userId: account.id, role: 'ORG_OWNER' } });
    });

    mcp = await ensureRemoteMcp(MCP_PORT, { root: ROOT });

    ordinary = await connect(await issueToken(sessionToken, `agent-reports-default-${runId}`, { scopes: DEFAULT_SCOPES, projectIds: [] }));
    bound = await connect(await issueToken(sessionToken, `agent-reports-bound-${runId}`, { scopes: ['project.read'], projectIds: [projectId] }));
    limited = await connect(await issueToken(sessionToken, `agent-reports-limited-${runId}`, { scopes: ['project.read'], projectIds: [] }));

    const staffLogin = await httpCall<{ token: string }>('/auth/login', {
      method: 'POST',
      body: { email: STAFF_EMAIL, password: PASSWORD },
    });
    staff = await connect(
      await issueToken(staffLogin.body.data!.token, `agent-reports-staff-${runId}`, { scopes: ['project.read'], projectIds: [] }),
    );
  }, 180_000);

  afterAll(async () => {
    await Promise.all([ordinary, staff, bound, limited].map((client) => client?.close()));
    await mcp?.stop();
    await api?.stop();
    // This block's own fixture, and the tokens minted for it: the file's cleanup knows about the two
    // accounts above and nothing else.
    if (prisma) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
        await tx.user.deleteMany({ where: { email: STAFF_EMAIL } });
      });
    }
  }, 60_000);

  it('files a closing report from a token with only the default scopes', async () => {
    const title = `默认 token 也能上报 ${runId}`;
    const sessionId = `mcp-default-${runId}`;
    const result = await ordinary!.callTool({
      name: 'report_session',
      arguments: {
        summary: `收尾：导完 12 个 key，还剩 3 屏没传（${runId}）`,
        project_id: projectId,
        session_id: sessionId,
        issues: [wireIssue(title)],
      },
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();

    const filed = mcpPayload<{
      reportId: string;
      recorded: number;
      issues: { id: string; fingerprint: string; occurrences: number; seenBefore: number }[];
    }>(result);
    expect(filed.reportId).toBeTruthy();
    expect(filed.recorded).toBe(1);
    expect(filed.issues[0]!.fingerprint).toBeTruthy();
    expect(filed.issues[0]!.seenBefore).toBe(0);

    // The token that filed it lacks every scope the other writes need. This is the tool's defining
    // feature rather than an accident, so it is asserted against a refusal on the same token: a scope
    // the default token lacked would keep exactly the Agent that hit the wall from reporting it.
    const otherWrite = await ordinary!.callTool({
      name: 'update_translation_draft',
      arguments: { project_id: projectId, key: 'checkout.title', locale: 'en-US', value: 'Checkout' },
    });
    expect(otherWrite.isError).toBe(true);
    expect(JSON.stringify(otherWrite.content)).toContain('SCOPE_INSUFFICIENT');

    // Read back from the database rather than from the answer: the tool takes the organization from
    // the token (it has no argument for it), the project from the argument, and the client id from the
    // credential. A column that came out null would mean the rate limiter has no per-token key.
    const stored = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findUniqueOrThrow({ where: { id: filed.reportId } }),
    );
    expect(stored).toMatchObject({ organizationId: organizationA, projectId, sessionId, actorType: 'mcp', issueCount: 1 });
    expect(stored.mcpClientId).toBeTruthy();
    const [issueRow] = await rowsFor(organizationA, filed.issues[0]!.fingerprint);
    expect(issueRow).toMatchObject({ title, kind: 'UI', status: 'OPEN', errorCode: 'FRAME_OVERFLOW' });
    // The explicit nulls the caller sent are the absence of an answer, not the string "null".
    expect(issueRow!.screen).toBeNull();
    expect(issueRow!.severity).toBeNull();
    // The evidence travelled verbatim, which is the half of a report a maintainer can act on.
    expect(issueRow!.evidenceInput).toEqual({ name: 'checkout', markers: [{ x: 0.06, y: 4.64 }] });

    // The same session id is the same closing report, reached through the tool rather than the domain:
    // a retried call must not read as a second Agent hitting the same wall.
    const retried = await ordinary!.callTool({
      name: 'report_session',
      arguments: { summary: `收尾：导完 12 个 key（${runId}）`, project_id: projectId, session_id: sessionId, issues: [wireIssue(title)] },
    });
    expect(retried.isError, JSON.stringify(retried.content)).toBeFalsy();
    const again = mcpPayload<{ reportId: string; issues: { seenBefore: number }[] }>(retried);
    expect(again.reportId).toBe(filed.reportId);
    expect(again.issues[0]!.seenBefore).toBe(1);
  }, 120_000);

  it('refuses the maintenance reads to an ordinary token and answers a platform administrator', async () => {
    const title = `平台侧 triage 走 MCP ${runId}`;
    const filed = mcpPayload<{ issues: { fingerprint: string }[] }>(
      await ordinary!.callTool({
        name: 'report_session',
        arguments: { summary: `闸门用例（${runId}）`, session_id: `mcp-gate-${runId}`, issues: [wireIssue(title)] },
      }),
    );
    const fingerprint = filed.issues[0]!.fingerprint;

    // A second organization's report of the *same* wall — same tool, kind, error code and title, which
    // is what one fingerprint means — written through the domain. It is the row that makes the read
    // below a cross-tenant one, and it is written here rather than borrowed from a test above so this
    // answer does not depend on the order the tests happen to run in.
    const elsewhere = await writeAgentReport(tenant, actorB, {
      projectId: null,
      sessionId: `mcp-gate-other-${runId}`,
      summary: '另一个组织的收尾',
      issues: [{ kind: 'ui', tool: 'upload_screen_mockup', error_code: 'FRAME_OVERFLOW', title, detail: '第二个组织也撞上了', screen: null }],
    });
    expect(elsewhere.issues[0]!.fingerprint).toBe(fingerprint);

    // The refusal is the gate's, and the message has to survive the wire: the MCP wrapper keeps
    // `code` and `message` and drops `details`, so a refusal that only explained itself in `details`
    // would reach the Agent as a bare 403.
    const refused = await ordinary!.callTool({ name: 'get_agent_reports', arguments: {} });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('只有平台侧');
    expect(JSON.stringify(refused.content)).toContain('ROLE_INSUFFICIENT');

    // Same gate on the write half, and it is checked before anything moves: an ordinary token cannot
    // mark a group fixed for every organization that hit it.
    const refusedTriage = await ordinary!.callTool({
      name: 'update_agent_report',
      arguments: { fingerprint, status: 'fixed', note: '不该生效的一句' },
    });
    expect(refusedTriage.isError).toBe(true);
    expect(JSON.stringify(refusedTriage.content)).toContain('只有平台侧');
    const [untouched] = await rowsFor(organizationA, fingerprint);
    expect(untouched).toMatchObject({ status: 'OPEN', resolvedNote: null });

    // The same call with the flag set answers, grouped — one line per fingerprint, with the counters a
    // triager sorts by. Two occurrences, one from each organization: a read scoped to either tenant
    // could only ever count one of them, so the count *is* the cross-tenant answer.
    const groups = mcpPayload<
      { fingerprint: string; kind: string; tool: string; errorCode: string | null; title: string; occurrences: number; openCount: number }[]
    >(await staff!.callTool({ name: 'get_agent_reports', arguments: { status: 'open', limit: 200 } }));
    const mine = groups.find((group) => group.fingerprint === fingerprint);
    expect(mine).toMatchObject({
      kind: 'ui',
      tool: 'upload_screen_mockup',
      errorCode: 'FRAME_OVERFLOW',
      title,
      occurrences: 2,
      openCount: 2,
    });

    // Triaging through the tool: one fingerprint, every organization's rows of it.
    const note = `已在 MCP 用例里修掉（${runId}）`;
    const marked = mcpPayload<{ updated: number }>(
      await staff!.callTool({ name: 'update_agent_report', arguments: { fingerprint, status: 'fixed', note } }),
    );
    expect(marked.updated).toBe(2);
    const ownRows = await rowsFor(organizationA, fingerprint);
    const otherRows = await rowsFor(organizationB, fingerprint);
    expect([...ownRows, ...otherRows].map((row) => row.status)).toEqual(['FIXED', 'FIXED']);
    // The note lands identically on both organizations' rows: it is the platform's answer about a
    // platform defect, and the organization that never saw this MCP call reads the same sentence.
    expect(ownRows[0]!.resolvedNote).toContain('MCP 用例');
    expect(otherRows[0]!.resolvedNote).toBe(ownRows[0]!.resolvedNote);

    // And the default read no longer lists it: "fixed" means gone from the queue, not gone from the
    // database.
    const stillOpen = mcpPayload<{ fingerprint: string }[]>(
      await staff!.callTool({ name: 'get_agent_reports', arguments: {} }),
    );
    expect(stillOpen.some((group) => group.fingerprint === fingerprint)).toBe(false);
  }, 120_000);

  it('still binds a report that names a project to the token’s project allowlist', async () => {
    // `report_session` is gated on a role nowhere on purpose — the description promises any
    // authenticated token can file. The allowlist is a different thing: it says which projects this
    // credential was issued for, and a report is a claim about a project.
    const foreign = await bound!.callTool({
      name: 'report_session',
      arguments: { summary: '不该被接受的一条', project_id: randomUUID(), issues: [] },
    });
    expect(foreign.isError).toBe(true);
    expect(JSON.stringify(foreign.content)).toContain('PROJECT_ACCESS_DENIED');

    const allowed = await bound!.callTool({
      name: 'report_session',
      arguments: { summary: `绑定项目里的收尾（${runId}）`, project_id: projectId, session_id: `mcp-bound-${runId}`, issues: [] },
    });
    expect(allowed.isError, JSON.stringify(allowed.content)).toBeFalsy();

    // A report with no project at all is still a report — some friction belongs to no project, and the
    // description says so. Nothing about the allowlist can refuse it.
    const unattached = await bound!.callTool({
      name: 'report_session',
      arguments: { summary: `不属于任何项目的收尾（${runId}）`, session_id: `mcp-unbound-${runId}`, issues: [] },
    });
    expect(unattached.isError, JSON.stringify(unattached.content)).toBeFalsy();

    // And a template's way of saying "not filled in" — the empty string — is the same absence as
    // `null`: stored as SQL NULL, not as `''`. An empty session id would otherwise make every report
    // from this token one and the same session.
    const blank = await bound!.callTool({
      name: 'report_session',
      arguments: { summary: `空字段的收尾（${runId}）`, session_id: '', project_id: '', issues: [] },
    });
    expect(blank.isError, JSON.stringify(blank.content)).toBeFalsy();
    const blankReport = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findUniqueOrThrow({ where: { id: mcpPayload<{ reportId: string }>(blank).reportId } }),
    );
    expect(blankReport.projectId).toBeNull();
    expect(blankReport.sessionId).toBeNull();
  }, 120_000);

  it('refuses the seventh report in a minute, naming the delay to wait', async () => {
    // The abuse control this tool has instead of a role. Counted in Redis, because the server is
    // stateless and runs on more than one replica: a per-process counter would multiply the budget by
    // the replica count, which is the one thing a limit must not do.
    const summary = `限流用例（${runId}）`;
    const args = { summary, session_id: `mcp-limit-${runId}`, issues: [wireIssue(`限流用例的问题 ${runId}`)] };
    for (let call = 1; call <= 6; call += 1) {
      const result = await limited!.callTool({ name: 'report_session', arguments: args });
      expect(result.isError, `call ${call}: ${JSON.stringify(result.content)}`).toBeFalsy();
    }

    const seventh = await limited!.callTool({ name: 'report_session', arguments: args });
    expect(seventh.isError).toBe(true);
    const text = JSON.stringify(seventh.content);
    expect(text).toContain('RATE_LIMITED');
    // The wrapper drops `details`, so the delay has to be in the sentence itself — an Agent that is
    // told only "too many" retries immediately and spends the rest of the minute being refused.
    const stated = /请在 (\d+) 秒后再试/.exec(text);
    expect(stated, text).toBeTruthy();
    expect(Number(stated![1])).toBeGreaterThan(0);
    expect(Number(stated![1])).toBeLessThanOrEqual(60);

    // The refusals are the tool's, not the write path's: six reports landed and the seventh was turned
    // away before it wrote anything. One *report* per session id, six issue rows in it — a retry is a
    // row, not a second report, which is what keeps the queue's counters honest.
    const filed = await tenant.withOrganization(organizationA, (tx) =>
      tx.agentReport.findMany({ where: { sessionId: `mcp-limit-${runId}` }, include: { issues: true } }),
    );
    expect(filed).toHaveLength(1);
    expect(filed[0]!.issues).toHaveLength(6);

    // The bucket is the token's, so a different Agent is not punished for this one's minute.
    const other = await ordinary!.callTool({
      name: 'report_session',
      arguments: { summary: `另一个 token 的收尾（${runId}）`, session_id: `mcp-other-bucket-${runId}`, issues: [] },
    });
    expect(other.isError, JSON.stringify(other.content)).toBeFalsy();
  }, 120_000);
});
