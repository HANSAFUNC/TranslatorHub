import type { Prisma } from '@localehub/database';
import { ErrorCode, LocaleHubError } from '@localehub/contracts';

/**
 * The terms that apply to a project, as one list.
 *
 * Three readers used to merge the two scopes themselves (`OR: [{ projectId }, { projectId: null }]`),
 * which meant a term that existed both organisation-wide and per project came back **twice** — QA
 * reported it twice, and when the two disagreed there was nothing to say which one the translator was
 * being held to. The merge is one rule, so it lives in one place.
 *
 * The rule, in full:
 *
 *   organisation row, no project row           → the organisation's term applies
 *   project row                                → the project's term applies, and says what it overrode
 *   project row with `disabled`                → the organisation's term is off *here*; nothing applies
 *   neither                                    → nothing applies
 *
 * "Disabled" exists so that switching off a company-wide term in one project does not require inventing
 * a same-named project row with an empty translation, which reads as a term rather than as an absence.
 */

/** The scopes a term can come from, in the order that decides. */
export type TermScope = 'organization' | 'project';

/** What a term is, once the two scopes have been reconciled. */
export interface ResolvedTerm {
  id: string;
  term: string;
  translations: Record<string, string>;
  caseSensitive: boolean;
  status: 'DRAFT' | 'APPROVED' | 'DEPRECATED';
  doNotTranslate: boolean;
  /** `{ "<locale>": ["never this"] }` */
  forbiddenTargets: Record<string, string[]>;
  scope: TermScope;
  /**
   * The organisation term this project row replaced, when there was one.
   *
   * Carried rather than dropped: "your project says 课程 → Course, the company says 课程 → Module" is a
   * thing somebody needs to see, and silently preferring one is how a termbase starts disagreeing with
   * itself.
   */
  overrides?: { term: string; translations: Record<string, string> };
}

/** Just enough of a Prisma client to read the two scopes. */
type GlossaryReader = Pick<Prisma.TransactionClient, 'glossaryTerm'>;

interface GlossaryRow {
  id: string;
  projectId: string | null;
  term: string;
  translations: unknown;
  caseSensitive: boolean;
  status: string;
  doNotTranslate: boolean;
  forbiddenTargets: unknown;
  disabled: boolean;
}

function asTranslations(value: unknown): Record<string, string> {
  return value && typeof value === 'object' ? (value as Record<string, string>) : {};
}

function asForbidden(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, string[]> = {};
  for (const [locale, list] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(list)) out[locale] = list.filter((entry): entry is string => typeof entry === 'string');
  }
  return out;
}

/**
 * Every term that applies to this project, one row per term.
 *
 * Ordered by term so a UI and a QA run agree on the shape of the list without either sorting it.
 */
export async function resolveGlossary(
  tx: GlossaryReader,
  params: { organizationId: string; projectId: string },
): Promise<ResolvedTerm[]> {
  const rows = (await tx.glossaryTerm.findMany({
    where: {
      organizationId: params.organizationId,
      OR: [{ projectId: params.projectId }, { projectId: null }],
    },
    orderBy: { term: 'asc' },
  })) as unknown as GlossaryRow[];

  const organization = new Map<string, GlossaryRow>();
  const project = new Map<string, GlossaryRow>();
  for (const row of rows) {
    // Case-insensitively, matching the unique index: a termbase that treats `Course` and `course` as two
    // entries is one nobody can keep clean, and `caseSensitive` is how a term says it means the case.
    (row.projectId ? project : organization).set(row.term.toLowerCase(), row);
  }

  const names = [...new Set([...organization.keys(), ...project.keys()])].sort();
  const resolved: ResolvedTerm[] = [];
  for (const name of names) {
    const own = project.get(name);
    if (own?.disabled) continue; // switched off here, deliberately, with no replacement
    const shared = organization.get(name);
    const row = own ?? shared;
    if (!row) continue;

    const overridden = own && shared ? { term: shared.term, translations: asTranslations(shared.translations) } : undefined;
    resolved.push({
      id: row.id,
      term: row.term,
      translations: asTranslations(row.translations),
      caseSensitive: row.caseSensitive,
      status: (row.status as ResolvedTerm['status']) ?? 'DRAFT',
      doNotTranslate: row.doNotTranslate,
      forbiddenTargets: asForbidden(row.forbiddenTargets),
      scope: own ? 'project' : 'organization',
      ...(overridden ? { overrides: overridden } : {}),
    });
  }
  return resolved;
}

/**
 * The translation this term demands in one locale, or null when it is not applicable there.
 *
 * `doNotTranslate` answers with the source term itself, so a caller does not have to know about the flag
 * to hold a translator to it — and so that adding a language does not silently lose the rule.
 */
export function termTarget(term: ResolvedTerm, locale: string): string | null {
  if (term.doNotTranslate) return term.status === 'DEPRECATED' ? null : term.term;
  const value = term.translations?.[locale];
  return value ? value : null;
}

/* ------------------------------------------------------------------ importing a termbase */

/** One entry of a termbase arriving from a caller that has parsed its own spreadsheet. */
export interface GlossaryImportEntry {
  term: string;
  translations?: Record<string, string>;
  case_sensitive?: boolean;
  do_not_translate?: boolean;
  forbidden_targets?: Record<string, string[]>;
  note?: string;
}

export interface GlossaryImportResult {
  created: string[];
  updated: string[];
  /** Terms somebody already settled, which a draft import is not allowed to rewrite. */
  untouched: { term: string; status: string; reason: string }[];
}

/** Just enough of a transaction to write terms. */
type GlossaryWriter = Pick<Prisma.TransactionClient, 'glossaryTerm'>;

/**
 * Bring an existing termbase in: upsert by term, one entry at a time.
 *
 * It lives here rather than in the MCP handler because the two rules it keeps are both about the
 * *entries*, not about the transport:
 *
 *  * **`translations` is optional on the wire.** The guide tells a caller unsure of a rendering to
 *    send the source word alone, and the column has no default — so the omission has to become an
 *    empty object here. It used to reach Prisma as a missing argument, and one untranslated term in a
 *    244-term batch failed the whole import with a message about `glossaryTerm.create()`.
 *  * **A batch that fails names the entry that broke it.** The transaction rolls the batch back, which
 *    is the point of a batch, but the caller is holding a 244-row spreadsheet: "terms[1]「提升业绩」"
 *    is a correction, "1 of 3 failed" is a bisect.
 */
export async function importGlossaryTerms(
  tx: GlossaryWriter,
  params: {
    organizationId: string;
    projectId: string;
    createdById: string | null;
    status: 'DRAFT' | 'APPROVED';
    terms: readonly GlossaryImportEntry[];
  },
): Promise<GlossaryImportResult> {
  const created: string[] = [];
  const updated: string[] = [];
  const untouched: GlossaryImportResult['untouched'] = [];

  for (const [index, entry] of params.terms.entries()) {
    try {
      // Case-insensitive, matching the unique index: `Course` and `course` are one term, and creating
      // the second one would fail against the index rather than say why.
      const existing = await tx.glossaryTerm.findFirst({
        where: {
          organizationId: params.organizationId,
          projectId: params.projectId,
          term: { equals: entry.term, mode: 'insensitive' },
        },
      });
      if (existing && existing.status !== 'DRAFT' && params.status !== 'APPROVED') {
        untouched.push({ term: existing.term, status: existing.status, reason: '已定稿或已废弃的词条只能由人改动' });
        continue;
      }
      const data: Record<string, unknown> = {
        status: params.status,
        caseSensitive: entry.case_sensitive ?? false,
        doNotTranslate: entry.do_not_translate ?? false,
        forbiddenTargets: (entry.forbidden_targets ?? null) as never,
        description: entry.note ?? null,
        // Importing a term is defining it, so a project row that had switched it off applies again: a
        // spreadsheet whose values land on a switched-off row would otherwise import silently into
        // nothing.
        disabled: false,
      };
      // Set only when the caller said something: on an update, an omitted translation means "leave the
      // one that is there". That is the rule `upsert_glossary_terms` states out loud, and blanking a
      // rendering because a second import did not repeat it would lose work nobody asked to lose.
      if (entry.translations !== undefined) data.translations = entry.translations;
      if (existing) {
        await tx.glossaryTerm.update({ where: { id: existing.id }, data: data as never });
        updated.push(existing.term);
      } else {
        await tx.glossaryTerm.create({
          data: {
            organizationId: params.organizationId,
            projectId: params.projectId,
            term: entry.term,
            createdById: params.createdById,
            // The column is required and has no default, and a term with no translation yet is a real
            // state rather than an error. Spread last, so a translation the caller did send wins.
            translations: entry.translations ?? {},
            ...data,
          } as never,
        });
        created.push(entry.term);
      }
    } catch (error) {
      throw entryFailure(index, entry, error);
    }
  }

  return { created, updated, untouched };
}

/**
 * One entry's failure, said in the caller's terms.
 *
 * The entry is named, and the driver's own message is deliberately **not** the message: what a caller got
 * here was a wall of code frames — `Invalid tx.glossaryTerm.create() invocation … Argument
 * 'translations' is missing` — that said nothing about which of 244 rows to go and fix. So the one thing
 * only this function knows goes in the message, and the cause goes where each reader can use it:
 * structured in `details` for the REST and audit surfaces, and in the server log for whoever is on call.
 */
function entryFailure(index: number, entry: GlossaryImportEntry, error: unknown): LocaleHubError {
  const cause = error instanceof Error ? error.message : String(error);
  const label = `第 ${index + 1} 条词条（terms[${index}]）「${entry.term}」`;
  console.error(`[glossary] import failed at ${label}:`, cause);
  // A refusal the platform itself raised already carries the code, status and wording the caller should
  // see, so it is kept — its message is ours, not a driver's.
  if (error instanceof LocaleHubError) {
    return new LocaleHubError(error.code, `导入词条失败：${label} —— ${error.message}`, error.status, error.details);
  }
  return new LocaleHubError(ErrorCode.INTERNAL_ERROR, `导入词条失败：${label} 写不进项目，整批已回滚。`, 500, {
    index,
    term: entry.term,
    cause: cause.slice(0, 500),
  });
}
