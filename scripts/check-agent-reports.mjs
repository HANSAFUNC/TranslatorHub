/**
 * Does the feedback loop ring? One run, against the live stack, in the order a session would.
 *
 * Every other check in this directory asks whether one surface *says* the right thing. This one
 * drives the loop the feature exists for and asks whether it closes:
 *
 *   report → the same wall counted, not duplicated → the platform side reads it, with the newest
 *   sighting's wrap-up attached → the group is marked fixed → the next sighting comes back as a new
 *   `open` row, and a call that collapsed two issues into it says so in the column.
 *
 * The last step is read straight out of Postgres, and that is deliberate: the one promise that must
 * not be taken on trust is that a credential pasted into a report is `[redacted]` on disk. Asking
 * the tool whether it redacted would be asking the leak to grade itself.
 *
 * The tokens are this script's own — an ordinary one (a DEVELOPER's, holding `project.read` and
 * nothing else, bound to the probe project it reports against) and a platform administrator's — and
 * both are revoked at the end. Reusing another check's token would spend a shared six-per-minute
 * budget, and the seventh call of the minute is refused with `RATE_LIMITED`, which reads as a gate
 * bug rather than as a budget.
 *
 *   node scripts/check-agent-reports.mjs
 *
 * Overrides: `API_BASE`, `MCP_URL`, `CHECK_DB_URL` (the service role: the rows are behind RLS and
 * this asks what was written, so it must not go through a layer that could answer from a policy).
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001/api/v1';
// The port the compose file publishes, not the address `GET /mcp/tools` reports: that one is the LAN
// address a *client on another machine* needs, and this check runs on the machine hosting the stack.
const MCP_URL = process.env.MCP_URL ?? 'http://127.0.0.1:3003/mcp';
const DB_URL = process.env.CHECK_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:55432/localehub';
const PASSWORD = 'demo-password-123';
/** The seeded organization owner, and the only seeded account with `isPlatformAdmin`. */
const ADMIN_EMAIL = 'demo@localehub.dev';
/** The seeded DEVELOPER: an organization member with no platform flag — the ordinary caller. */
const ORDINARY_EMAIL = 'dev@localehub.dev';
/** The fake credential planted in the platform's answer, in the shape this platform's own tokens have. */
const PLANTED_TOKEN = 'lh_mcp_abcdefghijklmnopqrstuvwxyz012345';

async function call(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

let failures = 0;
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

/**
 * One value out of Postgres, as an operator would read it (`-tA`: tuples only, no padding).
 *
 * The service role rather than the API's own `localehub_app`, because the question is what is on
 * disk: a tenant connection would answer "nothing" for rows that exist, and a policy is exactly
 * what this is trying to look behind.
 */
function psql(sql) {
  try {
    return execFileSync(process.env.PSQL ?? 'psql', [DB_URL, '-tA', '-c', sql], { encoding: 'utf8' }).trim();
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new Error(`${reason}（需要本机的 psql；地址可用 CHECK_DB_URL 覆盖，二进制可用 PSQL 覆盖）`);
  }
}

/**
 * One tool call, with the three shapes a result can take flattened into one.
 *
 * A tool the running server has never heard of is a JSON-RPC error rather than an `isError` result,
 * and the SDK raises it. That is one of the two states this script exists to tell apart — a server
 * built before the tools existed — so it is answered with a FAIL line, not a stack trace.
 */
async function tool(client, name, args) {
  let result;
  try {
    result = await client.callTool({ name, arguments: args });
  } catch (error) {
    return { isError: true, text: error instanceof Error ? error.message : String(error), payload: undefined };
  }
  const block = (result.content ?? [])[0];
  const text = block && block.type === 'text' ? block.text : '';
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  return { isError: Boolean(result.isError), text, payload };
}

/* ---------------------------------------------------------------------- setup */

const runId = Date.now().toString(36);
/** The title, with the run's own id inside it so this check's rows can be found — and removed. */
const TITLE = `坐标出框了（${runId}）`;

/* What this run creates, filled in as each piece is. Everything below the `try` can fail — a login,
   the token mint, `connect`, even `listTools` on an unreachable server — and the cleanup in the
   `finally` reads whatever was reached, so a half-finished run cannot leave a probe project or a
   1-day token behind in the shared demo organization. */
const revokeTokens = [];
const reportIds = [];
let fingerprint = '';
let project = null;
let adminSession = '';
let ordinaryClient;
let staffClient;

const login = async (email) => {
  const response = await call('/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
  if (response.status >= 300) throw new Error(`login as ${email} failed: ${JSON.stringify(response.body)}`);
  return response.body.data.token;
};

/**
 * Mint a token, and remember how to revoke it.
 *
 * `ownerSession` is the account whose identity the token carries — and it is what makes the ordinary
 * one ordinary, since `isPlatformAdmin` travels from the user row. The revocation on the other hand
 * goes through the administrator's session whatever the owner: revoking is an organization-level act
 * in this API (`DELETE /mcp-tokens/:id` asserts `PROJECT_MANAGER` at the organization), so the
 * DEVELOPER's session could not revoke even the token it just minted.
 */
const issueToken = async (ownerSession, body) => {
  const response = await call('/mcp-tokens', { method: 'POST', token: ownerSession, body });
  if (response.status >= 300) throw new Error(`token "${body.name}" failed: ${JSON.stringify(response.body)}`);
  const issued = response.body.data;
  revokeTokens.push({
    what: `the ${body.name} token is revoked`,
    undo: async () => {
      const revoked = await call(`/mcp-tokens/${issued.id}`, { method: 'DELETE', token: adminSession });
      if (revoked.status >= 300) throw new Error(JSON.stringify(revoked.body));
    },
  });
  return issued;
};

try {
  adminSession = await login(ADMIN_EMAIL);
  const ordinarySession = await login(ORDINARY_EMAIL);

  const created = await call('/projects', {
    method: 'POST',
    token: adminSession,
    body: { name: `Agent 上报检查 ${runId}`, sourceLocale: 'zh-CN', locales: ['en-US'] },
  });
  if (created.status >= 300) throw new Error(`could not create the probe project: ${JSON.stringify(created.body)}`);
  project = created.body.data;

  const ordinary = await issueToken(ordinarySession, {
    name: `agent-reports-check-${runId}`,
    // `project.read` and nothing else. The tool requires no scope at all, and a token that could not
    // write anything else is the honest shape of the caller this channel exists for.
    scopes: ['project.read'],
    // Bound to the probe project: a report is a claim about a project, and the allowlist is the one
    // authorization that does bind this tool.
    projectIds: [project.id],
    expiresInDays: 1,
  });
  const staff = await issueToken(adminSession, {
    name: `agent-reports-staff-${runId}`,
    scopes: ['project.read'],
    projectIds: [],
    expiresInDays: 1,
  });

  // Resolve the SDK from `apps/mcp-remote`, which declares it: `scripts/` has no node_modules.
  const require = createRequire(new URL('../apps/mcp-remote/package.json', import.meta.url));
  const sdk = (id) => pathToFileURL(require.resolve(id)).href;
  const { Client } = await import(sdk('@modelcontextprotocol/sdk/client/index.js'));
  const { StreamableHTTPClientTransport } = await import(sdk('@modelcontextprotocol/sdk/client/streamableHttp.js'));

  const connect = async (label, token) => {
    const client = new Client({ name: `agent-reports-${label}`, version: '0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    );
    return client;
  };

  ordinaryClient = await connect('check', ordinary.token);
  staffClient = await connect('staff', staff.token);

  const offered = (await ordinaryClient.listTools()).tools.map((row) => row.name);
  const feedback = ['report_session', 'get_agent_reports', 'update_agent_report'].filter((name) => offered.includes(name));
  console.log(`the running MCP offers ${offered.length} tools; of the closing three: ${feedback.join(', ') || '(none)'}`);

  const issue = (title) => ({
    kind: 'ui',
    tool: 'upload_screen_mockup',
    title,
    detail: 'y=4.64 的标记画到了画布外，平台的报告却写着 clean: true',
    error_code: 'FRAME_OVERFLOW',
    screen: '结算页',
    // The end this sighting was on. Only the first report names one, so the run proves both halves at
    // once: the fingerprint does not change (the second sighting still lands on the same group), and
    // the line shows the end of the *newest* sighting rather than inventing one.
    platform: 'android',
    severity: 'blocker',
    input: { project_id: project.id, name: 'checkout', markers: [{ x: 0.06, y: 4.64 }] },
    // The credential sits where it actually turns up: inside the platform's own answer, which echoes
    // the request's headers — pasted back verbatim, because that is what the tool's text asks for.
    response: {
      success: true,
      data: {
        report: { clean: true, findings: [] },
        request: { headers: { authorization: `Bearer ${PLANTED_TOKEN}` } },
      },
    },
  });

  /**
   * One closing report, with the wrap-up the tool requires and the issues this step is about.
   *
   * The `what` half of the summary is what makes the read's context assertions below discriminating:
   * the last report of the run says something no earlier report said, so a group that answers with the
   * *newest* sighting's summary is distinguishable from one that answers with the first sighting's.
   */
  const report = (sessionId, issues, what = '把结算页的标记传到平台') =>
    tool(ordinaryClient, 'report_session', {
      summary: `收尾：${what}，还剩 2 屏没传（${runId}）`,
      project_id: project.id,
      session_id: sessionId,
      issues,
    });

  /* --------------------------------------------------- 1–3. the Agent's half */

  const first = await report(`check-${runId}-1`, [issue(TITLE)]);
  check(!first.isError, 'a token holding only project.read can file a closing report', first.text.slice(0, 200));
  check(Boolean(first.payload?.reportId), 'the report comes back with its id', String(first.payload?.reportId));
  check(
    first.payload?.issues?.[0]?.seenBefore === 0,
    'nothing carried this fingerprint before it',
    `seenBefore: ${first.payload?.issues?.[0]?.seenBefore}`,
  );

  if (first.payload?.reportId) reportIds.push(first.payload.reportId);
  fingerprint = first.payload?.issues?.[0]?.fingerprint ?? '';

  if (first.isError) {
    console.log('\n（上报没成功，后面五步要的指纹无从谈起，先看上面那两行）');
  } else {
    // A second Agent describing the same wall never uses the same words: one sentence-final
    // punctuation mark is the smallest honest difference, and it must not become a second group.
    const second = await report(`check-${runId}-2`, [issue(`${TITLE}！`)]);
    if (second.payload?.reportId) reportIds.push(second.payload.reportId);
    check(
      second.payload?.issues?.[0]?.fingerprint === fingerprint,
      'a title one punctuation mark apart is the same fingerprint',
      String(second.payload?.issues?.[0]?.fingerprint),
    );
    check(
      second.payload?.issues?.[0]?.seenBefore === 1,
      'the second sighting counts the first',
      `seenBefore: ${second.payload?.issues?.[0]?.seenBefore}`,
    );

    /* ------------------------------------------------- 4–6. the platform side */

    const groups = await tool(staffClient, 'get_agent_reports', { limit: 200 });
    const group = groups.payload?.find?.((row) => row.fingerprint === fingerprint);
    check(Boolean(group), 'the platform side sees the group behind the fingerprint', groups.isError ? groups.text.slice(0, 200) : '');
    check(
      group?.occurrences === 2 && group?.openCount === 2,
      'two Agents’ sightings are one line with a count of two',
      `occurrences: ${group?.occurrences}, openCount: ${group?.openCount}`,
    );
    check(
      group?.kind === 'ui' && group?.tool === 'upload_screen_mockup' && group?.errorCode === 'FRAME_OVERFLOW',
      'the line keeps the fields that define the issue',
      `${group?.kind}/${group?.tool}/${group?.errorCode}`,
    );
    check(
      group?.platform === 'android',
      'the end the sighting was on is on the line',
      `platform: ${group?.platform}`,
    );
    // Both MCP clients in this run are the check's own, issued from the admin session: the name on
    // the line is what the issuing call called the token, and the prefix is the revocable half.
    check(
      typeof group?.reporter?.name === 'string' && group.reporter.name.includes('agent-reports') && Boolean(group?.reporter?.tokenPrefix),
      'the line says which token filed it, from the token itself',
      JSON.stringify(group?.reporter),
    );
    check(group?.projectName === project.name, 'and in which project, by name', `projectName: ${group?.projectName}`);

    const marked = await tool(staffClient, 'update_agent_report', {
      fingerprint,
      status: 'fixed',
      note: `已在检查脚本里标为已修（${runId}）`,
    });
    check(marked.payload?.updated === 2, 'marking the group moves every row of the fingerprint', `updated: ${marked.payload?.updated}`);

    // Read with `status: fixed` on purpose: the default read lists open groups only, so the point
    // here — that the fixed sightings are still counted beside the group — needs the other filter.
    const fixedGroups = await tool(staffClient, 'get_agent_reports', { status: 'fixed', limit: 200 });
    const fixedGroup = fixedGroups.payload?.find?.((row) => row.fingerprint === fingerprint);
    check(
      fixedGroup?.fixedCount === 2 && fixedGroup?.openCount === 0,
      'the fixed read shows both sightings, and nothing left open',
      `fixedCount: ${fixedGroup?.fixedCount}, openCount: ${fixedGroup?.openCount}`,
    );

    // The page's own read: same rows, tenant-scoped, and the end is a filter there rather than a
    // column nobody can narrow by. Read through the organization admin's session, because that is the
    // role the page runs as.
    const narrowed = await call(`/organization/agent-feedback?status=all&platform=android`, { token: adminSession });
    const pageItem = (narrowed.body?.data?.items ?? []).find((item) => item.fingerprint === fingerprint);
    check(Boolean(pageItem), 'the organization’s read filters by end', `status ${narrowed.status}`);
    check(
      pageItem?.reporter?.name?.includes?.('agent-reports') === true && pageItem?.projectName === project.name,
      'and carries the same reporter fields the tool does',
      JSON.stringify(pageItem?.reporter),
    );
    const otherEnd = await call(`/organization/agent-feedback?status=all&platform=ios`, { token: adminSession });
    check(
      !(otherEnd.body?.data?.items ?? []).some((item) => item.fingerprint === fingerprint),
      'an end nothing was filed under does not match it',
    );

    const third = await report(`check-${runId}-3`, [issue(TITLE), issue(TITLE)], '修好之后又撞上，这一次一次报了两条');
    if (third.payload?.reportId) reportIds.push(third.payload.reportId);
    const openNow = await tool(staffClient, 'get_agent_reports', { limit: 200 });
    const recurrence = openNow.payload?.find?.((row) => row.fingerprint === fingerprint);
    check(recurrence?.openCount === 1, 'the next sighting comes back as a new open row', `openCount: ${recurrence?.openCount}`);
    check(
      recurrence?.fixedCount === 2,
      'with the fixed ones still beside it — 已修 2 / 又有 1，不是重新打开',
      `fixedCount: ${recurrence?.fixedCount}`,
    );
    // One row in that call, two issues in it. `occurrences` sums the column across the group's rows, so
    // four is only the right answer if the collapse count reached disk: a read that counted rows would
    // say three, and the third sighting would look like an ordinary one second after the second.
    check(
      recurrence?.occurrences === 4 && recurrence?.openCount === 1,
      'a call that collapsed two issues counts two sightings in one row',
      `occurrences: ${recurrence?.occurrences}, openCount: ${recurrence?.openCount}`,
    );
    // The wrap-up travels with the line, and it is the newest sighting's: this run's third report is
    // the only one that says what this sentence says, so a read answering with the first sighting's
    // summary fails here.
    check(
      /修好之后又撞上/.test(recurrence?.summary ?? ''),
      'the group arrives with the newest sighting’s wrap-up, not the first one’s',
      String(recurrence?.summary ?? '').slice(0, 80),
    );

    /* ------------------------------------------------------ 7. the gate itself */

    const refused = await tool(ordinaryClient, 'get_agent_reports', {});
    check(refused.isError, 'an ordinary token cannot read the queue');
    check(
      /只有平台侧/.test(refused.text) && /ROLE_INSUFFICIENT/.test(refused.text),
      'and the refusal survives the wire with its code and its reason',
      refused.text.slice(0, 200),
    );

    /* ------------------------------------------- 8. what actually reached disk */

    let rowCount = '';
    let evidence = '';
    let collapsedOccurrences = '';
    try {
      rowCount = psql(`select count(*) from agent_report_issues where fingerprint = '${fingerprint}'`);
      evidence = psql(
        `select coalesce(string_agg(evidence_return::text, ' | '), '') from agent_report_issues where fingerprint = '${fingerprint}'`,
      );
      // The collapse count as the column holds it, which is the only place it can be *stored*: the
      // response says what this call merged, and the read above only aggregates. Both were green once
      // while the column kept its default of 1 on every row.
      collapsedOccurrences = psql(
        `select occurrences from agent_report_issues where fingerprint = '${fingerprint}' and status = 'OPEN'`,
      );
      check(Number(rowCount) === 3, 'the group is three rows in the database', `${rowCount} 行`);
      check(
        Number(collapsedOccurrences) === 2,
        'the row that collapsed two issues carries the count in the column',
        `occurrences: ${collapsedOccurrences}`,
      );
      check(evidence.includes('[redacted]'), 'the planted credential in the stored evidence is [redacted]');
      check(!evidence.includes(PLANTED_TOKEN), 'and the token itself is nowhere in the stored rows');
    } catch (error) {
      check(false, 'the stored evidence can be read out of the database', error instanceof Error ? error.message : String(error));
    }
  }
} finally {
  // The clients may never have been reached (a setup failure), and closing a transport is teardown
  // rather than an assertion, so each close is best-effort.
  for (const client of [ordinaryClient, staffClient]) {
    try {
      await client?.close();
    } catch {
      /* the connection is going away either way */
    }
  }

  // What this run left behind, removed in the order it went in: the rows, the credentials that wrote
  // them, then the project they were about. A failure in here is a check failure — the demo
  // organization is shared, and leaving a probe project behind is how the next run starts confused.
  //
  // A step whose work never happened says SKIP instead of `ok`: an `ok` for nothing is the
  // vacuous-pass shape this check is here to catch, and the first version of it printed exactly that
  // (`ok the closing reports … are removed` on a run that never filed one).
  const steps = [
    {
      what: 'the closing reports this run filed are removed from the database',
      when: fingerprint !== '' || reportIds.length > 0,
      nothing: 'no report row was ever filed',
      undo: async () => {
        if (fingerprint) psql(`delete from agent_report_issues where fingerprint = '${fingerprint}'`);
        if (reportIds.length) {
          psql(`delete from agent_reports where id in (${reportIds.map((id) => `'${id}'`).join(', ')})`);
        }
      },
    },
    ...revokeTokens,
    {
      what: 'the probe project is cleaned up',
      when: project !== null,
      nothing: 'the probe project was never created',
      undo: async () => {
        const removed = await call(`/projects/${project.id}?confirmName=${encodeURIComponent(project.name)}`, {
          method: 'DELETE',
          token: adminSession,
        });
        if (removed.status >= 300) throw new Error(JSON.stringify(removed.body));
      },
    },
  ];

  for (const step of steps) {
    // `when` is opt-in: the steps that always have work to do (the tokens this run minted) leave it
    // out, and only the conditional ones carry it.
    if (step.when === false) {
      console.log(`SKIP: ${step.what} — ${step.nothing}`);
      continue;
    }
    try {
      await step.undo();
      check(true, step.what);
    } catch (error) {
      check(false, step.what, error instanceof Error ? error.message : String(error));
    }
  }
}

if (failures) {
  console.error(`\nRESULT: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nRESULT: 反馈回路通了：上报 → 同一指纹归并计数（含一次调用里合并两条）→ 平台侧读取（带最新那次收尾的总结）与标记 → 复发作为新的 open 出现，证据里的 token 是 [redacted]');
