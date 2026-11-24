import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient, TenantPrisma } from '@localehub/database';
import {
  AGENT_REPORT_CODE_MAX,
  AGENT_REPORT_DETAIL_MAX,
  AGENT_REPORT_MAX_ISSUES,
  AGENT_REPORT_SUMMARY_MAX,
} from '@localehub/contracts';
import { listAgentReports, setAgentReportStatus, writeAgentReport } from '@localehub/domain';

/**
 * Agent feedback: where `report_session` puts what an Agent said, and how the platform team reads it
 * back.
 *
 * No HTTP surface exists for it yet — the three tools that call this arrive in a later task — so the
 * suite drives the domain the way `apps/cli/src/seed.ts` drives the tenant client: an organization, an
 * actor, and the real database. What that buys over a seam is the part worth pinning, because every
 * one of them is a place where two representations meet:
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
