import type { Prisma as PrismaTypes } from '@localehub/database';
import { ErrorCode, LocaleHubError, canonicalizeLocaleTag, contentHash } from '@localehub/contracts';

/**
 * Translation memory: approved source→target pairs, kept as an organisation-wide asset.
 *
 * The platform has always had the table and two readers (REST and MCP `search_translation_memory`),
 * but nothing ever wrote to it, so it always answered with an empty list. The write side lives here:
 * every translation that reaches APPROVED — by human review, by a repository import/push, or by a
 * resolved conflict — is upserted under (organisation, sourceLocale, targetLocale, sha256(source)).
 * The identity is the source hash rather than the key, so two keys with the same words share one
 * memory entry and a source edit becomes a new entry instead of overwriting the old pair.
 *
 * `usageCount` counts reuse, not lookups: a person adopting a suggestion in the editor, or the AI
 * returning the remembered translation as its candidate, bumps it. Reading the list stays read-only.
 */
export async function recordTranslationMemory(
  tx: PrismaTypes.TransactionClient,
  params: {
    organizationId: string;
    projectId: string;
    keyId: string;
    localeCode: string;
    value: string;
    status?: string;
    /** Known by callers that already read the key — avoids a lookup per entry in a bulk import. */
    sourceText?: string | null;
    sourceLocale?: string | null;
  },
): Promise<{ recorded: boolean }> {
  if (params.status !== 'APPROVED') return { recorded: false };
  const targetText = params.value.trim();
  if (!targetText) return { recorded: false };

  let sourceText = params.sourceText ?? null;
  let sourceLocale = params.sourceLocale ?? null;
  if (sourceText === null || sourceLocale === null) {
    const key = await tx.translationKey.findUnique({
      where: { id: params.keyId },
      select: {
        project: { select: { sourceLocale: true } },
        sourceVersions: { orderBy: { version: 'desc' }, take: 1, select: { value: true } },
      },
    });
    sourceText = key?.sourceVersions[0]?.value ?? null;
    sourceLocale = key?.project.sourceLocale ?? null;
  }
  if (!sourceText || !sourceText.trim() || !sourceLocale) return { recorded: false };

  const targetLocale = canonicalizeLocaleTag(params.localeCode);
  const canonicalSource = canonicalizeLocaleTag(sourceLocale);
  // The source language itself is not a translation: a project's source file is stored as an
  // approved entry too, and remembering 「中文 → 中文」 would only add noise.
  if (canonicalSource === targetLocale) return { recorded: false };

  const sourceHash = contentHash(sourceText);
  await tx.translationMemoryEntry.upsert({
    where: {
      organizationId_sourceLocale_targetLocale_sourceHash: {
        organizationId: params.organizationId,
        sourceLocale: canonicalSource,
        targetLocale,
        sourceHash,
      },
    },
    create: {
      organizationId: params.organizationId,
      projectId: params.projectId,
      sourceLocale: canonicalSource,
      targetLocale,
      sourceHash,
      sourceText,
      targetText,
    },
    // The same source re-approved with a different wording updates the memory; usageCount stays —
    // it is a measure of how often the entry was reused, not of how many times it was written.
    update: { sourceText, targetText },
  });
  return { recorded: true };
}

/**
 * Find approved pairs for a project, by a substring of the source (or the target).
 *
 * The project's source language scopes the result: the same organisation can hold a zh-CN project
 * and an en-US one, and a translation of a Chinese string is not a memory for an English source.
 */
export async function searchTranslationMemory(
  tx: PrismaTypes.TransactionClient,
  params: {
    organizationId: string;
    projectId: string;
    query: string;
    targetLocale?: string | null;
    limit?: number;
  },
) {
  const project = await tx.project.findUnique({ where: { id: params.projectId }, select: { sourceLocale: true } });
  if (!project) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Project ${params.projectId} not found`, 404);
  const query = params.query.trim();
  if (!query) return [];
  const limit = Math.min(Math.max(params.limit ?? 10, 1), 50);
  const rows = await tx.translationMemoryEntry.findMany({
    where: {
      organizationId: params.organizationId,
      sourceLocale: project.sourceLocale,
      ...(params.targetLocale ? { targetLocale: canonicalizeLocaleTag(params.targetLocale) } : {}),
      OR: [
        { sourceText: { contains: query, mode: 'insensitive' } },
        { targetText: { contains: query, mode: 'insensitive' } },
      ],
    },
    orderBy: [{ usageCount: 'desc' }, { updatedAt: 'desc' }],
    take: 50,
  });
  // A substring search finds 「查看我的课程」 for 「我的课程」 as readily as the exact source. The
  // exact source (then exact target) is the translation memory that actually matches this string,
  // so it comes first; containing matches stay below as related wording.
  const needle = query.toLowerCase();
  const score = (row: { sourceText: string; targetText: string }): number => {
    if (row.sourceText.trim().toLowerCase() === needle) return 0;
    if (row.targetText.trim().toLowerCase() === needle) return 1;
    return 2;
  };
  rows.sort(
    (a, b) =>
      score(a) - score(b) ||
      b.usageCount - a.usageCount ||
      b.updatedAt.getTime() - a.updatedAt.getTime(),
  );
  return rows.slice(0, limit);
}

/**
 * Exact matches for the strings an AI translation is about to translate, keyed by
 * `${targetLocale}\u0000${sourceHash}`. Exact (hash) rather than fuzzy on purpose: a memory is
 * offered as reference only when the source is the same words, never merely similar ones.
 */
export async function translationMemoryForTargets(
  tx: PrismaTypes.TransactionClient,
  params: {
    organizationId: string;
    sourceLocale: string;
    targets: readonly { locale: string; source: string }[];
  },
): Promise<Map<string, { id: string; targetText: string }>> {
  const index = new Map<string, { id: string; targetText: string }>();
  const hashes = [...new Set(params.targets.filter((target) => target.source.trim()).map((target) => contentHash(target.source)))];
  if (!hashes.length) return index;
  const locales = [...new Set(params.targets.map((target) => canonicalizeLocaleTag(target.locale)))];
  const rows = await tx.translationMemoryEntry.findMany({
    where: {
      organizationId: params.organizationId,
      sourceLocale: canonicalizeLocaleTag(params.sourceLocale),
      targetLocale: { in: locales },
      sourceHash: { in: hashes },
    },
    select: { id: true, targetLocale: true, sourceHash: true, targetText: true },
  });
  for (const row of rows) index.set(`${row.targetLocale}\u0000${row.sourceHash}`, { id: row.id, targetText: row.targetText });
  return index;
}

/** Count one reuse of a memory entry. Returns null when the id is not this organisation's. */
export async function markTranslationMemoryUsed(
  tx: PrismaTypes.TransactionClient,
  params: { organizationId: string; id: string },
) {
  const row = await tx.translationMemoryEntry.findFirst({
    where: { id: params.id, organizationId: params.organizationId },
    select: { id: true },
  });
  if (!row) return null;
  return tx.translationMemoryEntry.update({
    where: { id: row.id },
    data: { usageCount: { increment: 1 } },
  });
}
