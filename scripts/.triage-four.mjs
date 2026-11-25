/** Throwaway: mark the four reports about the new checks as fixed, through the real tool. */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const API = 'http://127.0.0.1:3001/api/v1';
const MCP_URL = 'http://127.0.0.1:3003/mcp';
const COMMIT = process.argv[2] ?? '(未提交)';
async function call(path, { method = 'GET', body, token } = {}) {
  const response = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}
const session = (await call('/auth/login', { method: 'POST', body: { email: 'demo@localehub.dev', password: 'demo-password-123' } })).body.data.token;
const issued = await call('/mcp-tokens', { method: 'POST', token: session, body: { name: `triage-four-${Date.now().toString(36)}`, scopes: ['project.read'], projectIds: [], expiresInDays: 1 } });
const require = createRequire(new URL('../apps/mcp-remote/package.json', import.meta.url));
const sdk = (id) => pathToFileURL(require.resolve(id)).href;
const { Client } = await import(sdk('@modelcontextprotocol/sdk/client/index.js'));
const { StreamableHTTPClientTransport } = await import(sdk('@modelcontextprotocol/sdk/client/streamableHttp.js'));
const client = new Client({ name: 'triage-four', version: '0' });
await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { authorization: `Bearer ${issued.body.data.token}` } } }));

const groups = [
  {
    fingerprint: '621b6267dc4327a3a2deaefabd21dc08',
    note:
      `已修（${COMMIT}）：判据不再拿盒子当字宽。两个盒子各自按 \`text-align\` 里的锚点 + 按字号估出来的文字宽度算**文字矩形**，再比文字矩形` +
      '（CJK 约 1 em/字、拉丁 0.5 em、数字 0.55 em；字号取页面写的，没写按浏览器默认 14px）。' +
      '所以「标题（左对齐、盒宽 240）+ 值（右对齐、盒宽 337）」这类同行排布不再报——文字各站一边、中间空着。' +
      '估宽只用来决定「要不要看」，不出现在 finding 里；真实重叠（两段字写进同一处）照旧报。',
  },
  {
    fingerprint: 'a54c3d3685bae0db7888699aed878239',
    note:
      `已修（${COMMIT}）：背景不再只沿祖先找，改成按**绘制顺序**读——文字之前（DOM 顺序在前）任何一层盖住这个文字盒、且自己有底色或图，` +
      '取最靠后的那一层当作「背后」。所以你那种「先画一个圆角面板、文字压在上面」的兄弟写法现在算得对：面板深色就不再报白字。' +
      '背景是图/渐变仍不算（平台读不出图里的颜色，不猜）。z-index 不建模，按 DOM 顺序读——写在前面的是调用方想让它在下面。',
  },
  {
    fingerprint: '52fbfef903e0f4b7112633cb61a68a31',
    note:
      `已修（${COMMIT}）：一页里放了同一屏的多个状态（每层都占满画框、叠在同一处）时，**层与层之间不再互相比重叠**——那是帧的写法，` +
      '只有一层是给读者看的（你报的 95 处都是这么来的）。层内两段字真的写进同一处，照旧报。' +
      '顺带说明：平台侧上传本来可以按 `frames` 分开传，那样每帧各算一次、根本不会有这个问题；本地 check 只有一个文件，所以按层判。' +
      '如果你更希望本地 check 也支持多帧（`--frames`），说一声，这属于新的输入形状。',
  },
  {
    fingerprint: 'd3a420815397de58bc640bb411b1a4b3',
    note:
      `已修（${COMMIT}）：两处都改了。判据上，位置（origin）与盒子（box）现在分开算——一层 \`position:relative\` 只写 ` +
      '`left/top` 不写宽高时，它**照样**给里面的元素定原点（你那种「只做偏移的包裹层」现在是合法的，标记会生效）；' +
      '只有当那一层的 `left/top` 读不出 px（百分比、`calc()`、`right:` 定位）时才算「算不出它画在哪」，' +
      '而这时报的是**它上面那一层**、并说清该补什么，不再指向那块图。',
  },
];
for (const group of groups) {
  const result = await client.callTool({ name: 'update_agent_report', arguments: { ...group, status: 'fixed' } });
  console.log(group.fingerprint.slice(0, 8), '→', result.content?.[0]?.text?.replace(/\s+/g, ' '));
}
await call(`/mcp-tokens/${issued.body.data.id}`, { method: 'DELETE', token: session });
