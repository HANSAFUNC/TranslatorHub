/**
 * Give existing markers their control category.
 *
 * `screen_mockup_markers.category` arrived with the control-category feature: new uploads classify
 * each marker from the markup (tag, class, component name, the rounded box behind the words) or, for
 * a hand-measured marker, from its component and text. Rows written before the column existed have
 * no stored answer; a read falls back to component + text, but the stored value is what the
 * `get_screen_mockup` grouping and the AI category filter read — so this fills it from the page,
 * where the markup still is.
 *
 * Dry run by default. `--confirm` writes, one update per (screen, category).
 *
 *   node scripts/backfill-marker-category.mjs                 # report only
 *   node scripts/backfill-marker-category.mjs --project <uuid> # one project
 *   node scripts/backfill-marker-category.mjs --confirm        # write
 */
import { createRequire } from 'node:module';

const require = createRequire(new URL('../packages/database/package.json', import.meta.url));
const { PrismaClient } = require('@prisma/client');
const { documentMarkerCategories, classifyControlCategory } = require('@localehub/contracts');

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
  const screens = await asOperator((tx) =>
    tx.screenMockup.findMany({
      where: { ...(only ? { projectId: only } : {}), markers: { some: { category: null } } },
      select: {
        id: true,
        name: true,
        document: true,
        markers: {
          select: { id: true, key: true, namespace: true, frame: true, component: true, text: true, category: true },
        },
      },
    }),
  );

  let pending = 0;
  let screensTouched = 0;
  const counts = {};
  for (const screen of screens) {
    const document = screen.document;
    const categories = document && Array.isArray(document.frames) ? documentMarkerCategories(document) : new Map();
    const byCategory = new Map();
    for (const marker of screen.markers) {
      if (marker.category) continue;
      const category =
        categories.get(`${marker.frame ?? ''}\u0000${marker.namespace}\u0000${marker.key}`) ??
        categories.get(`${marker.namespace}\u0000${marker.key}`) ??
        classifyControlCategory({ component: marker.component, text: marker.text });
      const ids = byCategory.get(category) ?? [];
      ids.push(marker.id);
      byCategory.set(category, ids);
      counts[category] = (counts[category] ?? 0) + 1;
      pending += 1;
    }
    if (!byCategory.size) continue;
    screensTouched += 1;
    if (!confirm) continue;
    await asOperator(async (tx) => {
      for (const [category, ids] of byCategory) {
        await tx.screenMockupMarker.updateMany({ where: { id: { in: ids } }, data: { category } });
      }
    });
  }

  console.log(
    `${confirm ? 'wrote' : 'would write'} ${pending} marker(s) across ${screensTouched} screen(s)` +
      Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .map(([category, count]) => `\n  ${category}: ${count}`)
        .join(''),
  );
  if (!confirm) console.log('dry run — pass --confirm to write');
} finally {
  await prisma.$disconnect();
}
