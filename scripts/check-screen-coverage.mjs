/**
 * 「没有遗漏文案」的两头对账，端到端。
 *
 * 这一轮之前，这条链路上只有一半是被看着的：报告会告诉你**这一页画得对不对**，但没有人告诉你
 * **项目里的 key 有没有哪一条一次都没出现在任何页面上**——整屏漏传是静默的。而「这一页上有文字却没有 key」
 * 同样是静默的：那行字不在标记里、不在编辑器里、也不会进翻译，页面看起来却是完整的。
 *
 * 所以这个检查走一遍真实的回路，问四个问题：
 *
 *   1. 导进来的 3 条 key，一屏都没画过时，`get_screen_coverage` 是不是 3/0 全没覆盖？
 *   2. 传一屏、只画其中 1 条、另外放一行**没有 key 的文案**：
 *      报告有没有把那一行点出来（`TEXT_WITHOUT_KEY`）？
 *   3. 覆盖数有没有变成 1/3，`unscreened` 是不是剩下那两条（按 key 排序、带 namespace）？
 *   4. `data-not-copy="1"` 回答过的文字，报告是不是就不再问了？
 *
 * 探针项目与 Token 用完即删。
 *
 *   node scripts/check-screen-coverage.mjs
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const API = process.env.API_BASE ?? 'http://127.0.0.1:3001/api/v1';
const MCP_URL = process.env.MCP_URL ?? 'http://127.0.0.1:3003/mcp';
const MARK = Date.now().toString(36);

async function call(path, { method = 'GET', body, token } = {}) {
  const response = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

let failures = 0;
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const session = (
  await call('/auth/login', { method: 'POST', body: { email: 'demo@localehub.dev', password: 'demo-password-123' } })
).body.data.token;
if (!session) throw new Error('login failed — is the stack up?');

const project = (
  await call('/projects', {
    method: 'POST',
    token: session,
    body: {
      name: `Screen coverage ${MARK}`,
      slug: `screen-coverage-${MARK}`,
      sourceLocale: 'zh-CN',
      locales: ['en-US'],
      platforms: ['ios'],
    },
  })
).body.data;

const issued = await call('/mcp-tokens', {
  method: 'POST',
  token: session,
  body: { name: `screen-coverage-${MARK}`, scopes: ['project.read', 'sync.push'], projectIds: [project.id], expiresInDays: 1 },
});
if (issued.status >= 300) throw new Error(`token: ${JSON.stringify(issued.body)}`);

const require = createRequire(new URL('../apps/mcp-remote/package.json', import.meta.url));
const sdk = (id) => pathToFileURL(require.resolve(id)).href;
const { Client } = await import(sdk('@modelcontextprotocol/sdk/client/index.js'));
const { StreamableHTTPClientTransport } = await import(sdk('@modelcontextprotocol/sdk/client/streamableHttp.js'));
const client = new Client({ name: 'screen-coverage', version: '0' });
await client.connect(
  new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { authorization: `Bearer ${issued.body.data.token}` } } }),
);
const tool = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? '';
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* not JSON — the message is the answer */ }
  return { isError: Boolean(result.isError), text, payload };
};

const KEYS = ['course.title', 'course.progress', 'course.exam'];
// The `<title>` is the field report this fixture pins: a tab label is document metadata, not copy, and
// the day the unkeyed-copy check shipped it reported every page's title. The count below is 1 because
// the title does not count.
const page = (body) =>
  '<!doctype html><html><head><meta charset="utf-8"><title>账号绑定 · 院制课</title>' +
  '<style>.k{position:absolute;left:24px;width:200px;height:24px;color:#101828;background-color:#ffffff}</style>' +
  `</head><body>${body}</body></html>`;

try {
  const imported = await tool('import_translations', {
    project_id: project.id,
    files: [
      {
        path: 'locales/zh-CN.json',
        locale: 'zh-CN',
        platform: 'ios',
        entries: KEYS.map((key) => ({ key, value: `源文 ${key}` })),
      },
    ],
    confirm: true,
  });
  check(!imported.isError, '三条 key 导进来了', imported.isError ? imported.text.slice(0, 200) : '');

  // 1. Nothing drawn yet: every key is unscreened.
  const empty = await tool('get_screen_coverage', { project_id: project.id });
  check(empty.payload?.keys?.total === 3, '没传过屏时总数是 3', JSON.stringify(empty.payload?.keys));
  check(empty.payload?.keys?.drawn === 0 && empty.payload?.keys?.unscreened === 3, '一条都没覆盖', JSON.stringify(empty.payload?.keys));
  check(empty.payload?.screens === 0, '屏数也是 0', `screens: ${empty.payload?.screens}`);

  // 2. One screen: one keyed line, one line with no key at all, one answered with data-not-copy.
  const uploaded = await tool('upload_screen_mockup', {
    project_id: project.id,
    name: '我的课程',
    platform: 'ios',
    locale: 'zh-CN',
    document: page(
      `<div class="k" style="top:120px" data-key="course.title" data-control="title">我的课程</div>` +
        `<div class="k" style="top:160px">结业考试</div>` +
        `<div class="k" style="top:200px" data-not-copy="1">共 3 门课程</div>`,
    ),
  });
  check(!uploaded.isError, '这一屏传上去了', uploaded.isError ? uploaded.text.slice(0, 240) : '');
  const codes = (uploaded.payload?.report?.findings ?? []).map((finding) => finding.code);
  check(codes.includes('TEXT_WITHOUT_KEY'), '没有 key 的那行被点出来了', JSON.stringify(codes));
  const finding = (uploaded.payload?.report?.findings ?? []).find((entry) => entry.code === 'TEXT_WITHOUT_KEY');
  check(finding?.count === 1, '只报那一行（<title> 不算）', `count: ${finding?.count}`);
  check(String(finding?.keys?.[0] ?? '').includes('结业考试'), '并且点名了它', JSON.stringify(finding?.keys));
  check(
    !JSON.stringify(uploaded.payload?.report?.findings ?? []).includes('共 3 门课程'),
    'data-not-copy 回答过的那行不再被问',
  );

  // 3. Coverage after that screen: one drawn, two left.
  const covered = await tool('get_screen_coverage', { project_id: project.id });
  check(covered.payload?.screens === 1, '现在有一屏', `screens: ${covered.payload?.screens}`);
  check(covered.payload?.keys?.drawn === 1 && covered.payload?.keys?.unscreened === 2, '覆盖 1/3', JSON.stringify(covered.payload?.keys));
  const left = (covered.payload?.unscreened_keys ?? []).map((row) => row.key);
  check(JSON.stringify(left.sort()) === JSON.stringify(['course.exam', 'course.progress']), '剩下的正是没画过的那两条', JSON.stringify(left));
  check(
    (covered.payload?.unscreened_keys ?? []).every((row) => typeof row.namespace === 'string'),
    '每条带 namespace，和维护者的匹配口径一致',
  );

  console.log('\n覆盖率读出来的样子：', JSON.stringify(covered.payload));

  /* ---- the mobile web page: canvas from the page, 端 from the keys --------------------------- */

  // The field case: a 390×844 page (the iOS *size*) whose keys are `web`, with a box down at y=820 —
  // 20px past the 800-tall web frame. Until this round the only way in was to file it as `ios` and
  // accept a 「Key 在 web，不在 ios」 badge on every marker.
  // Every box states all four numbers in one place, so the frame fit can measure them: a page whose
  // boxes are split across a class rule and an inline style is a page nothing can check.
  const box = (top) => `position:absolute;left:24px;top:${top}px;width:200px;height:24px;color:#101828;background-color:#ffffff`;
  const mobilePage = (canvas) =>
    `<!doctype html><html><head><style>${canvas}</style></head><body>` +
    `<div style="${box(120)}" data-key="course.title" data-control="title">我的课程</div>` +
    `<div style="${box(820)}" data-key="course.progress" data-control="label">底部</div>` +
    `</body></html>`;
  const declared = await tool('upload_screen_mockup', {
    project_id: project.id,
    name: '手机宽度的 Web 页面',
    platform: 'web',
    locale: 'zh-CN',
    document: mobilePage('body{width:390px;height:844px}'),
  });
  check(!declared.isError, '声明了画布的页面按 web 传得上去', declared.isError ? declared.text.slice(0, 240) : '');
  if (!declared.isError) {
    const detail = await call(`/projects/${project.id}/mockups/${declared.payload.mockupId}`, { token: session });
    const mockup = detail.body?.data?.mockup ?? {};
    check(
      mockup.width === 390 && mockup.height === 844,
      '而且画框就是页面声明的那个（不是 web 的 1280×800）',
      `${mockup.width}×${mockup.height}`,
    );
    const codes = (declared.payload?.report?.findings ?? []).map((finding) => finding.code);
    check(codes.includes('PLATFORM_HAS_NO_KEYS'), '报告点出「这一端项目里没有 key」', JSON.stringify(codes));
    const finding = (declared.payload?.report?.findings ?? []).find((entry) => entry.code === 'PLATFORM_HAS_NO_KEYS');
    check(String(finding?.title ?? '').includes('ios'), '并且点名 key 在哪一端', String(finding?.title ?? '').slice(0, 80));
  }

  // The same page without the declaration is the ordinary refusal: 820 + 24 is past a 800-tall frame.
  const undeclared = await tool('upload_screen_mockup', {
    project_id: project.id,
    name: '没声明画布的同款页面',
    platform: 'web',
    locale: 'zh-CN',
    document: mobilePage(''),
  });
  check(undeclared.isError, '同一页不声明画布就照旧被拒（画框才是判据）', undeclared.isError ? '' : '居然过了');
  check(/FRAME_OVERFLOW/.test(undeclared.text), '拒绝理由还是 FRAME_OVERFLOW', undeclared.text.slice(0, 120));
} finally {
  await call(`/mcp-tokens/${issued.body.data.id}`, { method: 'DELETE', token: session });
  await call(`/projects/${project.id}?confirmName=${encodeURIComponent(project.name)}`, { method: 'DELETE', token: session });
}

console.log(`\nRESULT: ${failures ? `${failures} 条不对` : '两头对账都合上了：页面上有字无 key 会报，项目里没上过界面的 key 能查出来'}`);
process.exit(failures ? 1 : 0);
