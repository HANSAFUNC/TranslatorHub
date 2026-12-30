import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PrismaClient } from '@localehub/database';
import { ensureApi, ensureRemoteMcp, type ApiHandle } from './api-harness';

/**
 * AI drafting: the contract around the model, not the model.
 *
 * What a live check can pin without a model behind it is the part a caller depends on before anything
 * is generated: what a request must name, which styles exist, and how many candidates can be asked
 * for. The generation itself is covered where a fake provider can answer deterministically
 * (`packages/domain/src/__tests__/ai-pi.test.ts`), and the end-to-end flow — style menu, three
 * candidates, adopting one into a DRAFT — was verified against the running stack by hand.
 *
 * The style refusal matters most: the caller is a person choosing from a menu, and an unknown value has
 * to come back with the list rather than quietly falling back to 默认 — a request for 幽默 answered in
 * the plain register is wrong in a way nobody can see.
 */

const ROOT = resolve(__dirname, '../../..');
const API_BASE = process.env.LOCALEHUB_API_URL ?? 'http://localhost:3001/api/v1';
const MCP_PORT = Number(process.env.CHECK_MCP_PORT ?? 3103);
const runId = Date.now().toString(36);

let api: ApiHandle | null = null;
let mcp: ApiHandle | null = null;
let client: Client | null = null;
let session = { email: '', password: '', token: '' };
let projectId = '';

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

async function call<T = unknown>(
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

beforeAll(async () => {
  api = await ensureApi(API_BASE, { root: ROOT });

  session = { email: `ai-${runId}@localehub.dev`, password: 'ai-password-123', token: '' };
  const prisma = new PrismaClient();
  try {
    const { hashPassword } = await import('@localehub/domain');
    const passwordHash = await hashPassword(session.password);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
      const user = await tx.user.create({
        data: { email: session.email, name: 'AI Suite', passwordHash, isPlatformAdmin: false },
      });
      const organization = await tx.organization.create({
        data: { name: `AI Org ${runId}`, slug: `ai-${runId}` },
      });
      await tx.membership.create({ data: { organizationId: organization.id, userId: user.id, role: 'ORG_OWNER' } });
    });
  } finally {
    await prisma.$disconnect();
  }

  const login = await call<{ token: string }>('/auth/login', {
    method: 'POST',
    body: { email: session.email, password: session.password },
  });
  session.token = login.body.data!.token;

  const project = await call<{ id: string }>('/projects', {
    method: 'POST',
    token: session.token,
    body: { name: `ai-project-${runId}`, sourceLocale: 'en-US', locales: ['ja-JP'] },
  });
  projectId = project.body.data!.id;

  // Two strings: one already translated into ja-JP (it must be left alone), one not (it is what the
  // editor's list has to show and the one-click button has to translate).
  const issued = await call<{ token: string }>('/mcp-tokens', {
    method: 'POST',
    token: session.token,
    body: { name: `ai-suite-${runId}`, scopes: ['project.read', 'repository.scan', 'sync.preview', 'sync.push'], projectIds: [projectId], expiresInDays: 1 },
  });
  expect(issued.status, JSON.stringify(issued.body.error)).toBe(201);
  mcp = await ensureRemoteMcp(MCP_PORT, { root: ROOT });
  client = new Client({ name: 'ai-suite', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${MCP_PORT}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${issued.body.data!.token}` } },
    }),
  );
  const imported = await client.callTool({
    name: 'import_translations',
    arguments: {
      project_id: projectId,
      confirm: true,
      files: [
        { path: 'web/en-US/common.json', locale: 'en-US', platform: 'web', entries: [
          { key: 'cart.bind', value: 'Bind WeChat now' },
          { key: 'cart.done', value: 'Already translated' },
        ] },
        { path: 'web/ja-JP/common.json', locale: 'ja-JP', platform: 'web', entries: [
          { key: 'cart.done', value: '翻訳済み' },
        ] },
      ],
    },
  });
  expect(imported.isError, JSON.stringify(imported.content)).toBeFalsy();
}, 180_000);

afterAll(async () => {
  await client?.close();
  await mcp?.stop();
  if (api) await api.stop();
});

describe('AI drafting contract', () => {
  it('refuses a request that names nothing to translate', async () => {
    const response = await call(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: { targetLocales: ['ja-JP'] },
    });
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body.error)).toMatch(/entryIds.*keys|keys.*entryIds/s);
  }, 30_000);

  it('refuses an unknown style with the list of the ones it has', async () => {
    const response = await call<{ accepted?: string[] }>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: { entryIds: ['00000000-0000-0000-0000-000000000000'], targetLocales: ['ja-JP'], style: 'poetic', writeDrafts: false },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(400);
    expect(response.body.error?.message).toContain('poetic');
    expect(response.body.error?.message).toContain('concise');
    expect((response.body.error?.details as { accepted?: string[] }).accepted).toEqual([
      'default',
      'concise',
      'playful',
      'formal',
      'custom:<说明>',
    ]);
  }, 30_000);

  it('refuses fewer than three candidates, because choosing is the point', async () => {
    const response = await call(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: { entryIds: ['00000000-0000-0000-0000-000000000000'], targetLocales: ['ja-JP'], options: 1, writeDrafts: false },
    });
    // The zod schema bounds it (422); the service would answer 400 if a caller got past it.
    expect(response.status).toBe(422);
  }, 30_000);

  it('answers with an empty result for a key the project does not have, without calling a model', async () => {
    const response = await call<{ results: unknown[] }>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: { keys: [{ key: 'not.in.this.project' }], targetLocales: ['ja-JP'], writeDrafts: false, style: 'concise' },
    });
    expect(response.status, JSON.stringify(response.body.error)).toBe(201);
    expect(response.body.data!.results).toEqual([]);
  }, 30_000);

  it('accepts batch mode and returns an empty result for unknown keys without calling a model', async () => {
    const response = await call<{ results: unknown[] }>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'not.in.this.project' }, { key: 'also.missing' }],
        targetLocales: ['ja-JP'],
        writeDrafts: false,
        batch: true,
      },
    });
    expect(response.status, JSON.stringify(response.body.error)).toBe(201);
    expect(response.body.data!.results).toEqual([]);
  }, 30_000);

  it('persists an image material, serves its bytes and deletes it', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const uploaded = await call<{ id: string; segments: unknown; recognizedAt: string | null; translatedAt: string | null }>(
      `/projects/${projectId}/materials`,
      {
        method: 'POST',
        token: session.token,
        body: { name: 'probe.png', imageBase64: `data:image/png;base64,${png.toString('base64')}` },
      },
    );
    expect(uploaded.status, JSON.stringify(uploaded.body.error)).toBe(201);
    expect(uploaded.body.data!.segments).toBeNull();
    expect(uploaded.body.data!.recognizedAt).toBeNull();
    expect(uploaded.body.data!.translatedAt).toBeNull();

    const list = await call<{ id: string }[]>(`/projects/${projectId}/materials`, { token: session.token });
    expect(list.body.data!.some((row) => row.id === uploaded.body.data!.id)).toBe(true);

    const image = await fetch(`${API_BASE}/projects/${projectId}/materials/${uploaded.body.data!.id}/image`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');

    const removed = await call(`/projects/${projectId}/materials/${uploaded.body.data!.id}`, {
      method: 'DELETE',
      token: session.token,
    });
    expect(removed.status).toBe(200);
  }, 30_000);

  it('requires recognition before translating or editing a material', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const uploaded = await call<{ id: string }>(`/projects/${projectId}/materials`, {
      method: 'POST',
      token: session.token,
      body: { name: 'stage.png', imageBase64: png.toString('base64') },
    });
    expect(uploaded.status, JSON.stringify(uploaded.body.error)).toBe(201);
    const id = uploaded.body.data!.id;
    const translated = await call(`/projects/${projectId}/materials/${id}/translate`, {
      method: 'POST',
      token: session.token,
      body: {},
    });
    expect(translated.status).toBe(409);
    expect(translated.body.error?.message).toContain('请先识别中英文');
    const edited = await call(`/projects/${projectId}/materials/${id}/segments`, {
      method: 'PATCH',
      token: session.token,
      body: { segments: [{ zh: '你好', en: 'Hello' }] },
    });
    expect(edited.status).toBe(409);
    await call(`/projects/${projectId}/materials/${id}`, { method: 'DELETE', token: session.token });
  }, 30_000);

  it('refuses a non-image material upload', async () => {
    const response = await call(`/projects/${projectId}/materials`, {
      method: 'POST',
      token: session.token,
      body: { name: 'bad.txt', imageBase64: Buffer.from('not an image').toString('base64') },
    });
    expect(response.status).toBe(422);
    expect(response.body.error?.message).toContain('只接受 PNG、JPEG、WebP');
  }, 30_000);

  it('accepts per-key rules and refuses an oversized one', async () => {
    const accepted = await call<{ results: unknown[] }>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'not.in.this.project' }],
        targetLocales: ['ja-JP'],
        writeDrafts: false,
        rules: [{ key: 'not.in.this.project', rule: '按钮文案不超过 8 个字' }],
      },
    });
    expect(accepted.status, JSON.stringify(accepted.body.error)).toBe(201);
    expect(accepted.body.data!.results).toEqual([]);

    const refused = await call(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'not.in.this.project' }],
        targetLocales: ['ja-JP'],
        writeDrafts: false,
        rules: [{ key: 'not.in.this.project', rule: 'x'.repeat(501) }],
      },
    });
    expect(refused.status).toBe(422);
  }, 30_000);
});

/**
 * The editor's list and the one-click button.
 *
 * Two things were invisible before this: a key with no translation in the locale did not appear at all
 * (the list was built from entries), and there was no way to translate a whole locale's gaps without
 * opening each row. What a live check can pin without a model is that the row is there with its source,
 * that 「有译文就不翻译」 is decided by the project's current state, and that a first draft can be
 * written for a key that had no entry — the generation itself is covered where a fake provider answers.
 */
describe('the editor: untranslated keys and the incremental button', () => {
  interface Row {
    keyId?: string;
    entryId: string | null;
    key: string;
    status: string;
    source: string | null;
    value: string;
  }
  interface Page {
    items: Row[];
    missing?: number;
    total: number;
  }

  it('lists a key with no translation, with its source text and 未翻译', async () => {
    const page = await call<Page>(`/projects/${projectId}/translations?locale=ja-JP&limit=50`, { token: session.token });
    expect(page.status).toBe(200);
    const rows = page.body.data!.items;
    const missing = rows.find((row) => row.key === 'cart.bind');
    expect(missing).toBeTruthy();
    expect(missing!.entryId).toBeNull();
    expect(missing!.status).toBe('UNTRANSLATED');
    expect(missing!.source).toBe('Bind WeChat now');
    expect(missing!.value).toBe('');
    // The translated one is there too, and it is an entry.
    const done = rows.find((row) => row.key === 'cart.done');
    expect(done?.entryId).not.toBeNull();
    expect(done?.value).toBe('翻訳済み');
    // The count the button reads: exactly one key has no usable translation.
    expect(page.body.data!.missing).toBe(1);
  }, 30_000);

  it('filters to the untranslated ones', async () => {
    const page = await call<Page>(`/projects/${projectId}/translations?locale=ja-JP&status=UNTRANSLATED&limit=50`, { token: session.token });
    expect(page.status).toBe(200);
    expect(page.body.data!.items.map((row) => row.key)).toEqual(['cart.bind']);
  }, 30_000);

  it('writes a first draft for a key that had no entry', async () => {
    const created = await call<{ entryId: string; status: string }>(`/projects/${projectId}/translations/draft-by-key`, {
      method: 'POST',
      token: session.token,
      body: { key: 'cart.bind', locale: 'ja-JP', value: '今すぐバインド' },
    });
    expect(created.status, JSON.stringify(created.body.error)).toBe(201);
    expect(created.body.data!.entryId).toBeTruthy();

    // The row it creates is the same row the list shows, now with an entry and a DRAFT status.
    const page = await call<Page>(`/projects/${projectId}/translations?locale=ja-JP&limit=50`, { token: session.token });
    const row = page.body.data!.items.find((item) => item.key === 'cart.bind')!;
    expect(row.entryId).toBe(created.body.data!.entryId);
    expect(row.value).toBe('今すぐバインド');
    expect(row.status).toBe('DRAFT');
    expect(page.body.data!.missing).toBe(0);
  }, 30_000);

  it('refuses a value that loses a placeholder, before anything is written', async () => {
    // Same rule as the editor's save: a placeholder dropped on the way in is a crash at runtime.
    const imported = await client!.callTool({
      name: 'import_translations',
      arguments: {
        project_id: projectId,
        confirm: true,
        files: [{ path: 'web/en-US/extra.json', locale: 'en-US', platform: 'web', entries: [{ key: 'cart.count', value: 'There are %d items' }] }],
      },
    });
    expect(imported.isError).toBeFalsy();
    const refused = await call(`/projects/${projectId}/translations/draft-by-key`, {
      method: 'POST',
      token: session.token,
      body: { key: 'cart.count', locale: 'ja-JP', value: 'いくつかあります' },
    });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body.error)).toContain('%d');
  }, 60_000);

  it('answers the empty case without calling a model', async () => {
    // A project with no keys has nothing missing: the endpoint must say so and stop, not start a model.
    const empty = await call<{ id: string }>('/projects', {
      method: 'POST',
      token: session.token,
      body: { name: `ai-empty-${runId}`, sourceLocale: 'en-US', locales: ['ja-JP'] },
    });
    const response = await call<{ translated: unknown[]; failed: unknown[]; remaining: number }>(
      `/projects/${empty.body.data!.id}/ai/translate-missing`,
      { method: 'POST', token: session.token, body: { locale: 'ja-JP' } },
    );
    expect(response.status, JSON.stringify(response.body.error)).toBe(201);
    expect(response.body.data).toEqual({ translated: [], failed: [], remaining: 0 });
  }, 30_000);
});

/**
 * Limiting the AI to one kind of control.
 *
 * A screen's copy is classified by the control it sits on (button, title, input, …) and the AI can be
 * pointed at one kind: 「只翻按钮」 leaves headings alone. The model is not called here — `chosen` is
 * the caller's own candidate, so what is pinned is the *selection*: which keys enter the request at
 * all, and that a key on a different control is not written.
 */
describe('limiting AI translation by control category', () => {
  it('prepares a screen whose keys sit on different controls', async () => {
    const html =
      '<!doctype html><html><body>' +
      '<h1 data-key="cart.count" data-control="title" style="position:absolute;left:20px;top:10px;width:300px;height:24px;color:#111111">There are %d items</h1>' +
      '<input data-key="cart.search" data-control="input" style="position:absolute;left:20px;top:50px;width:200px;height:32px" />' +
      '<div data-key="cart.bind" data-control="button" style="position:absolute;left:20px;top:100px;width:160px;height:40px;text-align:center;color:#111111">Bind WeChat now</div>' +
      '</body></html>';
    const uploaded = await call(`/projects/${projectId}/mockups`, {
      method: 'POST',
      token: session.token,
      body: { name: 'category-probe', platform: 'web', locale: 'en-US', document: html, replace: true },
    });
    expect(uploaded.status, JSON.stringify(uploaded.body.error)).toBe(201);
  }, 30_000);

  it('translates only the keys on the asked-for control, through REST and through MCP', async () => {
    interface Translated {
      results: { key: string; written: boolean; value: string }[];
    }
    // Both keys are asked for, but only the button is in the requested category.
    const titleOnly = await call<Translated>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'cart.bind' }, { key: 'cart.count' }],
        targetLocales: ['ja-JP'],
        writeDrafts: true,
        chosen: '全%d 件',
        categories: ['title'],
      },
    });
    expect(titleOnly.status, JSON.stringify(titleOnly.body.error)).toBe(201);
    expect(titleOnly.body.data!.results.map((row) => row.key)).toEqual(['cart.count']);
    expect(titleOnly.body.data!.results[0]!.written).toBe(true);

    const buttonOnly = await call<Translated>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'cart.bind' }, { key: 'cart.count' }],
        targetLocales: ['ja-JP'],
        writeDrafts: true,
        chosen: '今すぐバインド',
        categories: ['button'],
      },
    });
    expect(buttonOnly.status, JSON.stringify(buttonOnly.body.error)).toBe(201);
    expect(buttonOnly.body.data!.results.map((row) => row.key)).toEqual(['cart.bind']);

    // The same selection over MCP: cart.count is a heading, so asking for buttons returns nothing.
    const wrongCategory = await client!.callTool({
      name: 'translate_entries',
      arguments: {
        project_id: projectId,
        keys: [{ key: 'cart.count' }],
        target_locales: ['ja-JP'],
        write_drafts: false,
        chosen: '全%d 件',
        categories: ['button'],
      },
    });
    expect(wrongCategory.isError, JSON.stringify(wrongCategory.content)).toBeFalsy();
    const empty = JSON.parse((wrongCategory.content as { text: string }[])[0]!.text) as Translated;
    expect(empty.results).toEqual([]);
  }, 60_000);

  it('tells the caller an unknown category is not one of the ten, and finds nothing for an absent one', async () => {
    const refused = await call(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: { keys: [{ key: 'cart.bind' }], targetLocales: ['ja-JP'], writeDrafts: false, categories: ['buttons'] },
    });
    expect(refused.status).toBe(422);

    // No screen shows a badge: with that filter there is nothing missing to translate, and no model call.
    const none = await call<{ translated: unknown[]; failed: unknown[]; remaining: number }>(
      `/projects/${projectId}/ai/translate-missing`,
      { method: 'POST', token: session.token, body: { locale: 'ja-JP', categories: ['badge'] } },
    );
    expect(none.status, JSON.stringify(none.body.error)).toBe(201);
    expect(none.body.data).toEqual({ translated: [], failed: [], remaining: 0 });
  }, 30_000);
});


/**
 * AI 翻译配置：按控件分类设置固定条件.
 *
 * The conditions are a project setting, not a request parameter: a project knows that its buttons
 * want short verbs and its headings want noun phrases, and every AI translation of copy on that
 * control should carry that without the caller retyping it. The model is not called here (`chosen`
 * is the caller's own candidate) — what is pinned is that the setting saves and validates, and that
 * each result carries the conditions of the controls its key actually sits on, over REST and MCP.
 */
describe('AI translation configuration per control category', () => {
  it('saves and reads per-category conditions, refusing unknown categories and over-long text', async () => {
    const saved = await call<{ aiPolicy: { categoryConditions: Record<string, string> } }>(`/projects/${projectId}`, {
      method: 'PATCH',
      token: session.token,
      body: { aiPolicy: { categoryConditions: { button: ' 不超过 8 个字 ', title: '名词短语' } } },
    });
    expect(saved.status, JSON.stringify(saved.body.error)).toBe(200);
    // Whitespace is collapsed on save, the way a custom style is.
    expect(saved.body.data!.aiPolicy.categoryConditions).toEqual({ button: '不超过 8 个字', title: '名词短语' });

    const read = await call<{ aiPolicy: { categoryConditions: Record<string, string> } }>(`/projects/${projectId}`, {
      token: session.token,
    });
    expect(read.body.data!.aiPolicy.categoryConditions).toEqual({ button: '不超过 8 个字', title: '名词短语' });

    const unknown = await call(`/projects/${projectId}`, {
      method: 'PATCH',
      token: session.token,
      body: { aiPolicy: { categoryConditions: { buttons: '短一点' } } },
    });
    expect(unknown.status).toBe(422);
    const tooLong = await call(`/projects/${projectId}`, {
      method: 'PATCH',
      token: session.token,
      body: { aiPolicy: { categoryConditions: { button: '长'.repeat(201) } } },
    });
    expect(tooLong.status).toBe(422);
    // The refusals wrote nothing: the earlier valid conditions are still what the project holds.
    const after = await call<{ aiPolicy: { categoryConditions: Record<string, string> } }>(`/projects/${projectId}`, {
      token: session.token,
    });
    expect(after.body.data!.aiPolicy.categoryConditions).toEqual({ button: '不超过 8 个字', title: '名词短语' });
  }, 30_000);

  it('rides the configured conditions on each result according to the controls its key sits on', async () => {
    interface Translated {
      results: { key: string; conditions: string[] }[];
    }
    const translated = await call<Translated>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'cart.count' }, { key: 'cart.bind' }],
        targetLocales: ['ja-JP'],
        writeDrafts: false,
        chosen: '全%d 件',
      },
    });
    expect(translated.status, JSON.stringify(translated.body.error)).toBe(201);
    const byKey = new Map(translated.body.data!.results.map((row) => [row.key, row.conditions]));
    expect(byKey.get('cart.count')).toEqual(['For title (标题) controls: 名词短语']);
    expect(byKey.get('cart.bind')).toEqual(['For button (按钮) controls: 不超过 8 个字']);

    // A key no screen shows has no control category, so no condition applies to it.
    const unshown = await call<Translated>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'cart.done' }],
        targetLocales: ['ja-JP'],
        writeDrafts: false,
        chosen: '已翻译',
      },
    });
    expect(unshown.status, JSON.stringify(unshown.body.error)).toBe(201);
    expect(unshown.body.data!.results[0]!.conditions).toEqual([]);

    // The same conditions come back over MCP: the configuration is the project's, not the surface's.
    const viaMcp = await client!.callTool({
      name: 'translate_entries',
      arguments: {
        project_id: projectId,
        keys: [{ key: 'cart.count' }],
        target_locales: ['ja-JP'],
        write_drafts: false,
        chosen: '全%d 件',
      },
    });
    expect(viaMcp.isError, JSON.stringify(viaMcp.content)).toBeFalsy();
    const parsed = JSON.parse((viaMcp.content as { text: string }[])[0]!.text) as Translated;
    expect(parsed.results[0]!.conditions).toEqual(['For title (标题) controls: 名词短语']);
  }, 60_000);
});
