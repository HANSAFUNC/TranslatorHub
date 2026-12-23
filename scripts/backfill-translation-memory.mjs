/**
 * Fill the translation memory from translations that are already APPROVED.
 *
 * New approvals (review, repository import/push, resolved conflict) write a memory row as they
 * happen. Entries approved before that wiring existed have no row, so this script walks them once
 * and upserts the same (organisation, sourceLocale, targetLocale, sha256(source)) pairs. It is
 * idempotent: re-running updates the remembered wording in place and keeps `usage_count`.
 *
 * Dry run by default. `--confirm` writes, `--project <uuid>` limits it to one project.
 *
 *   node scripts/backfill-translation-memory.mjs                 # report only
 *   node scripts/backfill-translation-memory.mjs --project <uuid>
 *   node scripts/backfill-translation-memory.mjs --confirm
 */
import { createRequire } from 'node:module';

const require = createRequire(new URL('../packages/database/package.json', import.meta.url));
const { PrismaClient } = require('@prisma/client');
const { contentHash, canonicalizeLocaleTag } = require('@localehub/contracts');

const args = process.argv.slice(2);
const confirm = args.includes('--confirm');
const only = args.includes('--project') ? args[args.indexOf('--project') + 1] : null;

const prisma = new PrismaClient();

/** Run `fn` with the RLS bypass on: an operator script has no organization context to scope to. */
async function asOperator(fn) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.bypass_rls', 'on', true)`);
      return fn(tx);
    },
    { timeout: 600_000, maxWait: 30_000 },
  );
}

try {
  const projects = await asOperator((tx) =>
    tx.project.findMany({
      where: only ? { id: only } : {},
      select: { id: true, organizationId: true, sourceLocale: true },
    }),
  );

  /** One row per memory identity, so a bulk import's repeated strings collapse to one upsert. */
  const pairs = new Map();
  let scanned = 0;
  for (const project of projects) {
    const entries = await asOperator((tx) =>
      tx.translationEntry.findMany({
        where: { projectId: project.id, status: 'APPROVED', value: { not: '' } },
        select: {
          localeCode: true,
          value: true,
          key: {
            select: {
              sourceVersions: { orderBy: { version: 'desc' }, take: 1, select: { value: true } },
            },
          },
        },
      }),
    );
    const sourceLocale = canonicalizeLocaleTag(project.sourceLocale);
    for (const entry of entries) {
      scanned += 1;
      const sourceText = entry.key.sourceVersions[0]?.value ?? '';
      const targetText = entry.value.trim();
      if (!sourceText.trim() || !targetText) continue;
      const targetLocale = canonicalizeLocaleTag(entry.localeCode);
      if (targetLocale === sourceLocale) continue;
      const sourceHash = contentHash(sourceText);
      const identity = `${project.organizationId}|${sourceLocale}|${targetLocale}|${sourceHash}`;
      pairs.set(identity, {
        organizationId: project.organizationId,
        projectId: project.id,
        sourceLocale,
        targetLocale,
        sourceHash,
        sourceText,
        targetText,
      });
    }
  }

  if (confirm) {
    const rows = [...pairs.values()];
    const chunk = 500;
    for (let start = 0; start < rows.length; start += chunk) {
      const slice = rows.slice(start, start + chunk);
      await asOperator(async (tx) => {
        for (const row of slice) {
          await tx.translationMemoryEntry.upsert({
            where: {
              organizationId_sourceLocale_targetLocale_sourceHash: {
                organizationId: row.organizationId,
                sourceLocale: row.sourceLocale,
                targetLocale: row.targetLocale,
                sourceHash: row.sourceHash,
              },
            },
            create: row,
            update: { sourceText: row.sourceText, targetText: row.targetText },
          });
        }
      });
    }
  }

  console.log(
    `${confirm ? 'wrote' : 'would write'} ${pairs.size} translation-memory pair(s) from ${scanned} approved entr(ies) across ${projects.length} project(s)`,
  );
  if (!confirm) console.log('dry run — pass --confirm to write');
} finally {
  await prisma.$disconnect();
}
