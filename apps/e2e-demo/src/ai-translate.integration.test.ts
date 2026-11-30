import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@localehub/database';
import { ensureApi, type ApiHandle } from './api-harness';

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
const runId = Date.now().toString(36);

let api: ApiHandle | null = null;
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
}, 120_000);

afterAll(async () => {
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
});
