/**
 * The app's own clipping, end to end, through the same door an agent uses.
 *
 * The caller's field report: a card's vector decoration sits at a negative offset and is wider than
 * the screen because the card's `clipsToBounds` cuts it. Written faithfully the replica was refused —
 * `FRAME_OVERFLOW` on upload — and wrapped in `overflow:hidden` it was warned about as a box that may
 * be discarding copy; the caller hand-cropped the asset, which renders right and is geometrically a
 * lie. The mark that answers it (`data-clipped-by-parent`) had already been written once and withdrawn,
 * because the way it decided "there is no copy to lose" could be fooled five ways.
 *
 * So this check drives the whole chain and asks the two questions that matter, against the live stack:
 *
 *   1. does the declared clip get through, with the decoration out of the frame measurement and the
 *      clipping box no longer counted as one that may be throwing copy away?
 *   2. and does everything that should still be refused, or still be warned about, survive the mark —
 *      the same page without it, a mark with no clipping container to back it, and a clipping box that
 *      also holds copy?
 *
 * Every probe project it creates is deleted, and the token it issues is revoked.
 *
 *   node scripts/check-clip-declaration.mjs
 *
 * Overrides: `API_BASE`.
 */
const API = process.env.API_BASE ?? 'http://127.0.0.1:3001/api/v1';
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

/** The card's own clipping: a 390×230 window at y=8, and a decoration that runs past it on three sides. */
const CARD = 'position:absolute;left:0px;top:8px;width:390px;height:230px;overflow:hidden;';
const DECOR = 'position:absolute;left:-11px;top:-52px;width:421px;height:236px;';
const ASSET = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI0MjEiIGhlaWdodD0iMjM2Ij48cmVjdCB3aWR0aD0iNDIxIiBoZWlnaHQ9IjIzNiIgZmlsbD0iI2ZmZiIvPjwvc3ZnPg==';

const page = (body) => `<!doctype html><html><body>${body}</body></html>`;
const marked = (decorated = true) =>
  page(
    `<div style="${CARD}">` +
      `<img ${decorated ? 'data-clipped-by-parent="1" ' : ''}src="${ASSET}" data-key="course.title" data-control="label" style="${DECOR}"/>` +
      `</div>`,
  );

const session = (
  await call('/auth/login', { method: 'POST', body: { email: 'demo@localehub.dev', password: 'demo-password-123' } })
).body.data.token;
if (!session) throw new Error('login failed — is the stack up?');

const created = await call('/projects', {
  method: 'POST',
  token: session,
  body: {
    name: `Clip declaration ${MARK}`,
    slug: `clip-declaration-${MARK}`,
    sourceLocale: 'zh-CN',
    locales: ['en-US'],
    platforms: ['ios'],
  },
});
if (created.status !== 201) throw new Error(`project: ${JSON.stringify(created.body)}`);
const project = created.body.data;

const issued = await call('/mcp-tokens', {
  method: 'POST',
  token: session,
  body: {
    name: `clip-declaration-${MARK}`,
    scopes: ['project.read', 'sync.push'],
    projectIds: [project.id],
    expiresInDays: 1,
  },
});
if (issued.status >= 300) throw new Error(`token: ${JSON.stringify(issued.body)}`);
const token = issued.body.data.token;

try {
  const upload = (document, name) =>
    call(`/projects/${project.id}/mockups`, {
      method: 'POST',
      token,
      body: { name, platform: 'ios', locale: 'zh-CN', document },
    });

  // 1. The declared clip gets through, and both findings about it are gone.
  const declared = await upload(marked(), '卡片装饰（已声明）');
  const codes = (declared.body?.data?.report?.findings ?? []).map((finding) => finding.code);
  check(declared.status === 201, '声明的裁剪能传上去', `status ${declared.status}`);
  check(!codes.includes('FRAME_OVERFLOW'), '不再报画框越界', JSON.stringify(codes));
  check(!codes.includes('CLIPPED_BOX'), '不再报"盒子可能丢掉内容"', JSON.stringify(codes));
  check(declared.body?.data?.report?.stats?.frameOverflow === 0, '画框越界的计数是 0');
  check((declared.body?.data?.report?.stats?.measuredBoxes ?? 0) === 1, '只量了卡片自己的盒子');
  check(declared.body?.data?.report?.stats?.clipped === 0, '收口盒子不再计入 clipped');

  // 2. Without the mark, nothing changed: the ordinary refusal.
  const plain = await upload(marked(false), '卡片装饰（没声明）');
  check(plain.status === 422, '同一页没有标记就照旧被拒', `status ${plain.status}`);
  check(/FRAME_OVERFLOW/.test(JSON.stringify(plain.body)), '拒绝理由还是 FRAME_OVERFLOW');

  // 3. A mark the platform cannot verify changes nothing either: with no clipping container the
  //    decoration would simply be drawn outside the frame, which is what the refusal is about.
  const unbacked = await upload(page(`<div style="${CARD.replace('overflow:hidden;', '')}"><img data-clipped-by-parent="1" src="${ASSET}" data-key="course.title" data-control="label" style="${DECOR}"/></div>`), '没有收口容器');
  check(unbacked.status === 422, '没有收口容器的标记不作数', `status ${unbacked.status}`);

  // 4. The warning the mark must not silence: a clipping box that holds copy as well keeps it, even
  //    though the decoration inside it is verified and the frame measurement leaves it out.
  const withCopy = await upload(
    page(
      `<div style="${CARD}">` +
        `<img data-clipped-by-parent="1" src="${ASSET}" data-key="course.title" data-control="label" style="${DECOR}"/>` +
        `<span data-key="course.row" data-control="label" style="position:absolute;left:20px;top:20px;width:180px;height:20px;">已完成 3 门</span>` +
        `</div>`,
    ),
    '收口盒子里还有文案',
  );
  const copyCodes = (withCopy.body?.data?.report?.findings ?? []).map((finding) => finding.code);
  check(withCopy.status === 201, '装饰自己仍然不越框，所以还能传', `status ${withCopy.status}`);
  check(copyCodes.includes('CLIPPED_BOX'), '盒子里还有文案时，CLIPPED_BOX 照旧报', JSON.stringify(copyCodes));

  console.log('\n已声明那一页的报告：', JSON.stringify(declared.body?.data?.report?.stats ?? {}));
} finally {
  await call(`/mcp-tokens/${issued.body.data.id}`, { method: 'DELETE', token: session });
  await call(`/projects/${project.id}?confirmName=${encodeURIComponent(project.name)}`, { method: 'DELETE', token: session });
}

console.log(`\nRESULT: ${failures ? `${failures} 条不对` : '声明的裁剪通了，别的都没被它带走'}`);
process.exit(failures ? 1 : 0);
