import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PrismaClient } from '@localehub/database';
import { ensureApi, ensureRemoteMcp, type ApiHandle } from './api-harness';

/**
 * Translation memory: approved translations become reusable references.
 *
 * What is pinned here is the wiring that was missing: importing approved translations (and approving
 * a draft by hand) writes memory rows, the REST and MCP readers see them scoped to the project's
 * source language, adopting one bumps its reuse count, and an AI request carries the remembered
 * wording — proven without a model by asking the AI endpoint to adopt the remembered candidate and
 * observing the count move.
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
let projectName = '';

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

interface MemoryRow {
  id: string;
  sourceLocale: string;
  targetLocale: string;
  sourceText: string;
  targetText: string;
  usageCount: number;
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

async function search(query: string, locale = 'ja-JP'): Promise<MemoryRow[]> {
  const response = await call<MemoryRow[]>(
    `/projects/${projectId}/translation-memory?query=${encodeURIComponent(query)}&locale=${locale}`,
    { token: session.token },
  );
  expect(response.status, JSON.stringify(response.body.error)).toBe(200);
  return response.body.data!;
}

beforeAll(async () => {
  api = await ensureApi(API_BASE, { root: ROOT });

  session = { email: `tm-${runId}@localehub.dev`, password: 'tm-password-123', token: '' };
  const prisma = new PrismaClient();
  try {
    const { hashPassword } = await import('@localehub/domain');
    const passwordHash = await hashPassword(session.password);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
      const user = await tx.user.create({
        data: { email: session.email, name: 'TM Suite', passwordHash, isPlatformAdmin: false },
      });
      const organization = await tx.organization.create({
        data: { name: `TM Org ${runId}`, slug: `tm-${runId}` },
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

  projectName = `tm-project-${runId}`;
  const project = await call<{ id: string }>('/projects', {
    method: 'POST',
    token: session.token,
    body: { name: projectName, sourceLocale: 'en-US', locales: ['ja-JP'] },
  });
  projectId = project.body.data!.id;

  const issued = await call<{ token: string }>('/mcp-tokens', {
    method: 'POST',
    token: session.token,
    body: {
      name: `tm-suite-${runId}`,
      scopes: ['project.read', 'repository.scan', 'sync.preview', 'sync.push'],
      projectIds: [projectId],
      expiresInDays: 1,
    },
  });
  expect(issued.status, JSON.stringify(issued.body.error)).toBe(201);
  mcp = await ensureRemoteMcp(MCP_PORT, { root: ROOT });
  client = new Client({ name: 'tm-suite', version: '0.0.0' });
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
        {
          path: 'web/en-US/common.json',
          locale: 'en-US',
          platform: 'web',
          entries: [
            { key: 'cart.title', value: 'Checkout' },
            { key: 'cart.titleLong', value: 'Checkout page' },
            { key: 'cart.pay', value: 'Pay now' },
            { key: 'cart.empty', value: 'Your cart is empty' },
          ],
        },
        {
          path: 'web/ja-JP/common.json',
          locale: 'ja-JP',
          platform: 'web',
          entries: [
            { key: 'cart.title', value: 'お会計' },
            { key: 'cart.titleLong', value: 'チェックアウトページ' },
            { key: 'cart.pay', value: '今すぐ支払う' },
          ],
        },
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

describe('translation memory', () => {
  it('remembers approved translations from an import, scoped to the project source language', async () => {
    const title = await search('Checkout');
    expect(title).toHaveLength(2);
    // The exact source comes before the containing one (「Checkout page」).
    expect(title[0]).toMatchObject({
      sourceLocale: 'en-US',
      targetLocale: 'ja-JP',
      sourceText: 'Checkout',
      targetText: 'お会計',
      usageCount: 0,
    });
    expect(title[1]!.sourceText).toBe('Checkout page');

    // The source-language row of the import is not a translation and must not become memory.
    expect(await search('Checkout', 'en-US')).toEqual([]);
    // Searching by the target side finds the pair too.
    expect((await search('お会計'))[0]!.sourceText).toBe('Checkout');
  }, 30_000);

  it('answers the same search over MCP', async () => {
    const result = await client!.callTool({
      name: 'search_translation_memory',
      arguments: { project_id: projectId, query: 'Pay now', locale: 'ja-JP', limit: 5 },
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    const rows = JSON.parse((result.content as { text: string }[])[0]!.text) as MemoryRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sourceText: 'Pay now', targetText: '今すぐ支払う' });
  }, 30_000);

  it('remembers a draft when a person approves it', async () => {
    const draft = await call<{ entryId: string }>(`/projects/${projectId}/translations/draft-by-key`, {
      method: 'POST',
      token: session.token,
      body: { key: 'cart.empty', locale: 'ja-JP', value: 'カートは空です' },
    });
    expect(draft.status, JSON.stringify(draft.body.error)).toBe(201);
    const approved = await call(`/projects/${projectId}/translations/review`, {
      method: 'POST',
      token: session.token,
      body: { entryIds: [draft.body.data!.entryId], decision: 'APPROVE' },
    });
    expect(approved.status, JSON.stringify(approved.body.error)).toBe(201);

    const rows = await search('Your cart is empty');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ targetText: 'カートは空です', usageCount: 0 });
  }, 30_000);

  it('counts reuse when an editor adopts a suggestion and when the AI returns the remembered wording', async () => {
    const [title] = await search('Checkout');
    const used = await call<MemoryRow>(`/projects/${projectId}/translation-memory/${title!.id}/use`, {
      method: 'POST',
      token: session.token,
    });
    expect(used.status, JSON.stringify(used.body.error)).toBe(201);
    expect(used.body.data!.usageCount).toBe(1);
    expect((await search('Checkout'))[0]!.usageCount).toBe(1);

    const unknown = await call(`/projects/${projectId}/translation-memory/00000000-0000-0000-0000-000000000000/use`, {
      method: 'POST',
      token: session.token,
    });
    expect(unknown.status).toBe(404);

    // `chosen` skips the model: what is pinned is that the request attached the exact memory match
    // for this key and counted it when the returned candidate was the remembered wording.
    const ai = await call<{ results: { key: string; value: string }[] }>(`/projects/${projectId}/ai/translate`, {
      method: 'POST',
      token: session.token,
      body: {
        keys: [{ key: 'cart.pay' }],
        targetLocales: ['ja-JP'],
        writeDrafts: false,
        chosen: '今すぐ支払う',
      },
    });
    expect(ai.status, JSON.stringify(ai.body.error)).toBe(201);
    expect(ai.body.data!.results[0]!.value).toBe('今すぐ支払う');
    expect((await search('Pay now'))[0]!.usageCount).toBe(1);
  }, 60_000);
});
