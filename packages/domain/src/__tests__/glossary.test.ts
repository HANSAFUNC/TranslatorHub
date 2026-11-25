import { describe, expect, it } from 'vitest';

import { LocaleHubError } from '@localehub/contracts';

import { importGlossaryTerms, resolveGlossary, termTarget, type ResolvedTerm } from '../glossary';
import { glossaryFindings, runQaRules, type QaCandidateEntry } from '../qa';

/**
 * The termbase's two halves: the rule that decides *which* term applies, and the rule that decides
 * *how loud* a violation of it is.
 *
 * Both were the reason a termbase could not be trusted. The reconciliation was three separate
 * `OR: [{projectId}, {projectId: null}]` queries, so a term that existed in both scopes came back
 * twice and a disagreement between them was invisible; and every violation was a WARNING, so a term
 * somebody had signed off on counted for exactly as much as one a machine had guessed at.
 */

interface Row {
  id: string;
  projectId: string | null;
  term: string;
  translations?: Record<string, string>;
  caseSensitive?: boolean;
  status?: string;
  doNotTranslate?: boolean;
  forbiddenTargets?: Record<string, string[]>;
  disabled?: boolean;
}

/** Just enough of a transaction to answer the one query `resolveGlossary` makes. */
function reader(rows: Row[]) {
  return {
    glossaryTerm: {
      findMany: async () => rows.map((row) => ({ caseSensitive: false, doNotTranslate: false, disabled: false, ...row })),
    },
  } as never;
}

const SCOPES = { organizationId: 'org-1', projectId: 'proj-1' };

describe('resolveGlossary', () => {
  it('lets a project term win, and says what it won over', async () => {
    const resolved = await resolveGlossary(
      reader([
        { id: 'org', projectId: null, term: '课程', translations: { 'en-US': 'Module' } },
        { id: 'proj', projectId: 'proj-1', term: '课程', translations: { 'en-US': 'Course' } },
      ]),
      SCOPES,
    );

    // One row, not two. The old merge returned both and let the caller pick.
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.translations['en-US']).toBe('Course');
    expect(resolved[0]!.scope).toBe('project');
    // The disagreement is carried rather than dropped, because "your project overrode the company"
    // is exactly what somebody needs to see before they wonder why a term changed meaning.
    expect(resolved[0]!.overrides).toEqual({ term: '课程', translations: { 'en-US': 'Module' } });
  });

  it('applies an organisation term where the project has nothing to say', async () => {
    const resolved = await resolveGlossary(
      reader([{ id: 'org', projectId: null, term: 'LocaleHub', translations: { 'ja-JP': 'ロケールハブ' } }]),
      SCOPES,
    );

    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.scope).toBe('organization');
    expect(resolved[0]!.overrides).toBeUndefined();
  });

  it('switches an organisation term off in one project without inventing a replacement', async () => {
    const resolved = await resolveGlossary(
      reader([
        { id: 'org', projectId: null, term: '课程', translations: { 'en-US': 'Module' } },
        { id: 'proj', projectId: 'proj-1', term: '课程', disabled: true },
      ]),
      SCOPES,
    );

    // Nothing applies here. The alternative — a same-named project row with an empty translation —
    // reads as a term, so every reader downstream would have to know that empty means absent.
    expect(resolved).toEqual([]);
  });

  it('treats one spelling of a term as one term, whatever its case', async () => {
    const resolved = await resolveGlossary(
      reader([
        { id: 'org', projectId: null, term: 'Course', translations: { 'en-US': 'Course' } },
        { id: 'proj', projectId: 'proj-1', term: 'course', translations: { 'en-US': 'Kurs' } },
      ]),
      SCOPES,
    );

    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.overrides).toBeDefined();
  });

  it('ignores a term belonging to another scope', async () => {
    // The query is scoped to the project and the organisation; a row from anywhere else arriving
    // here would be a tenant leak, so the resolver must not treat it as this project's.
    const resolved = await resolveGlossary(reader([{ id: 'org', projectId: null, term: 'Home', translations: {} }]), SCOPES);
    expect(resolved.map((term) => term.term)).toEqual(['Home']);
  });
});

describe('termTarget', () => {
  const base: ResolvedTerm = {
    id: 't',
    term: 'LocaleHub',
    translations: { 'en-US': 'LocaleHub', 'ja-JP': 'ロケールハブ' },
    caseSensitive: false,
    status: 'APPROVED',
    doNotTranslate: false,
    forbiddenTargets: {},
    scope: 'project',
  };

  it('answers with the translation for the locale that has one', () => {
    expect(termTarget(base, 'ja-JP')).toBe('ロケールハブ');
  });

  it('answers nothing for a locale the term does not speak', () => {
    // Not the source term: a term that has not been translated into a language must not silently
    // become "leave it as it is", which is a different instruction.
    expect(termTarget(base, 'ko-KR')).toBeNull();
  });

  it('holds a do-not-translate term to its own spelling in every language', () => {
    // The reason the flag exists: without it a product name has to be repeated per locale, and a
    // new locale silently loses the rule.
    expect(termTarget({ ...base, doNotTranslate: true }, 'ko-KR')).toBe('LocaleHub');
    expect(termTarget({ ...base, doNotTranslate: true }, 'ja-JP')).toBe('LocaleHub');
  });

  it('drops a deprecated term even at the locale it has a value for', () => {
    expect(termTarget({ ...base, status: 'DEPRECATED' }, 'ja-JP')).toBe('ロケールハブ');
    expect(termTarget({ ...base, status: 'DEPRECATED', doNotTranslate: true }, 'ja-JP')).toBeNull();
  });
});

interface StoredRow {
  id: string;
  term: string;
  status?: string;
  translations?: Record<string, string>;
}

/**
 * Just enough of a transaction to answer the two queries `importGlossaryTerms` makes.
 *
 * The lookup matches case-insensitively, the way PostgreSQL's `mode: 'insensitive'` comparison does —
 * `Course` and `course` are one term — because that is what decides create from update. `failOn`
 * makes one entry's write throw, which is how a batch that fails halfway is reproduced here.
 */
function writer(options: { rows?: StoredRow[]; failOn?: string; failWith?: unknown } = {}) {
  const rows = options.rows ?? [];
  const written: { op: 'create' | 'update'; term: string; data: Record<string, unknown> }[] = [];
  return {
    written,
    glossaryTerm: {
      findFirst: async ({ where }: { where: { term: { equals: string } } }) => {
        const row = rows.find((candidate) => candidate.term.toLowerCase() === where.term.equals.toLowerCase());
        return row ? { status: 'DRAFT', ...row } : null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (options.failOn !== undefined && options.failOn === data.term) throw options.failWith ?? new Error('write refused');
        written.push({ op: 'create', term: String(data.term), data });
        return { id: `id-${written.length}` };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        written.push({ op: 'update', term: rows.find((row) => row.id === where.id)?.term ?? '', data });
        return { id: where.id };
      },
    },
  };
}

const IMPORT = { organizationId: 'org-1', projectId: 'proj-1', createdById: 'user-1', status: 'DRAFT' as const };

/**
 * Bringing a termbase in, from the caller's side.
 *
 * `translations` is optional on the wire — the guide tells a caller that is unsure of a rendering to
 * send the source word alone — and the column has no default, so the omission used to reach Prisma and
 * come back as `Argument 'translations' is missing` on entry 1 of 244. What a caller can act on is
 * *which* entry broke the batch: naming it is the difference between one correction and a bisect.
 */
describe('importGlossaryTerms', () => {
  it('imports a term with no translation yet as an empty entry, rather than failing the batch', async () => {
    const tx = writer();

    const result = await importGlossaryTerms(tx as never, { ...IMPORT, terms: [{ term: '提升业绩' }] });

    expect(result.created).toEqual(['提升业绩']);
    // A term nothing has been translated into is a real state — the field was left out because the
    // caller does not know the rendering yet, not because the term should not exist.
    expect(tx.written[0]!.data.translations).toEqual({});
  });

  it('stores the translations it was given, unchanged', async () => {
    const tx = writer();

    await importGlossaryTerms(tx as never, {
      ...IMPORT,
      terms: [{ term: '提升业绩', translations: { 'en-US': 'Improve performance' }, note: '结算' }],
    });

    expect(tx.written[0]!.data).toMatchObject({
      translations: { 'en-US': 'Improve performance' },
      description: '结算',
      status: 'DRAFT',
    });
  });

  it('names the entry that broke the batch, and lets the transaction roll the whole batch back', async () => {
    // The shape of what a caller actually got: the driver's own message, with its code frames, and no
    // clue which of the rows it had just sent was the one that could not be written.
    const driverMessage =
      'Invalid `tx.glossaryTerm.create()` invocation in packages/domain/dist/glossary.js:131:39\n\n' +
      '  128     updated.push(existing.term);\n→ 131     await tx.glossaryTerm.create({\n' +
      '          +   translations: JsonNullValueInput | Json\n\nArgument `translations` is missing.';
    const tx = writer({ failOn: '提升业绩', failWith: new Error(driverMessage) });

    const failure = await importGlossaryTerms(tx as never, {
      ...IMPORT,
      terms: [{ term: '结算' }, { term: '提升业绩' }, { term: '课程' }],
    }).catch((error: unknown) => error);

    // Which entry, in the caller's own indexing — "terms[1]「提升业绩」" is a fix; "1 of 3 failed" is a
    // bisect, and the batch was 244 terms the one time this happened.
    expect(failure).toBeInstanceOf(LocaleHubError);
    expect((failure as LocaleHubError).message).toContain('提升业绩');
    expect((failure as LocaleHubError).message).toContain('terms[1]');
    // …and the driver's wall of code frames is not what the caller reads. It stays structured, where the
    // REST and audit surfaces can see it and the log has it.
    expect((failure as LocaleHubError).message).not.toContain('glossaryTerm.create()');
    expect((failure as LocaleHubError).details).toMatchObject({ index: 1, term: '提升业绩' });
    expect(JSON.stringify((failure as LocaleHubError).details)).toContain('Argument `translations` is missing');
    // The throw is what rolls the batch back: nothing after the failing entry was attempted.
    expect(tx.written.map((write) => write.term)).toEqual(['结算']);
  });

  it('keeps the code and status a failure already carried', async () => {
    // A refusal the platform itself raised is the caller's answer; wrapping it in a generic code would
    // throw away the one part of it the caller can switch on.
    const refusal = new LocaleHubError('POLICY_VIOLATION', '这个词条不能由 Agent 写入', 403);
    const tx = writer({ failOn: '提升业绩', failWith: refusal });

    const failure = (await importGlossaryTerms(tx as never, { ...IMPORT, terms: [{ term: '提升业绩' }] }).catch(
      (error: unknown) => error,
    )) as LocaleHubError;

    expect(failure.code).toBe('POLICY_VIOLATION');
    expect(failure.status).toBe(403);
    expect(failure.message).toContain('terms[0]');
  });

  it('does not rewrite a term somebody approved', async () => {
    const tx = writer({ rows: [{ id: 't1', term: 'Course', status: 'APPROVED' }] });

    const result = await importGlossaryTerms(tx as never, {
      ...IMPORT,
      terms: [{ term: 'course', translations: { 'ja-JP': '講座' } }],
    });

    expect(result.updated).toEqual([]);
    expect(result.untouched).toMatchObject([{ term: 'Course', status: 'APPROVED' }]);
    expect(tx.written).toEqual([]);
  });

  it('leaves the stored translations alone when an update does not carry any', async () => {
    // The sibling rule `upsert_glossary_terms` follows: a caller that only knows the source word must
    // not blank out the rendering somebody already filled in.
    const tx = writer({ rows: [{ id: 't1', term: 'Course', translations: { 'ja-JP': 'コース' } }] });

    const result = await importGlossaryTerms(tx as never, { ...IMPORT, terms: [{ term: 'Course' }] });

    expect(result.updated).toEqual(['Course']);
    expect(tx.written[0]!.data.translations).toBeUndefined();
  });
});

/** One entry, in the shape the rules read. */
function entry(overrides: Partial<QaCandidateEntry> = {}): QaCandidateEntry {
  return {
    entryId: 'e1',
    key: 'home.title',
    locale: 'ja-JP',
    platform: 'web',
    namespace: 'ui',
    value: '',
    status: 'DRAFT',
    sourceValue: '',
    sourceLocale: 'en-US',
    ...overrides,
  };
}

const term = (overrides: Partial<NonNullable<QaCandidateEntry['glossaryTerms']>[number]> = {}) => ({
  term: 'Course',
  translations: { 'ja-JP': 'コース' },
  caseSensitive: false,
  status: 'APPROVED' as const,
  doNotTranslate: false,
  forbiddenTargets: {},
  ...overrides,
});

describe('how loud a termbase violation is', () => {
  it('fails an approved term, because that is what approved means', () => {
    const [finding] = runQaRules([
      entry({ sourceValue: 'Course list', value: 'モジュール一覧', glossaryTerms: [term()] }),
    ]);

    expect(finding!.ruleCode).toBe('GLOSSARY_TERM_MISSING');
    // The whole point of the state: an approved term gets into the release gate, a draft does not.
    expect(finding!.severity).toBe('ERROR');
  });

  it('only warns about one nobody has approved yet', () => {
    const [finding] = runQaRules([
      entry({ sourceValue: 'Course list', value: 'モジュール一覧', glossaryTerms: [term({ status: 'DRAFT' })] }),
    ]);

    expect(finding!.severity).toBe('WARNING');
  });

  it('says nothing about a term that has been replaced', () => {
    const findings = runQaRules([
      entry({ sourceValue: 'Course list', value: 'モジュール一覧', glossaryTerms: [term({ status: 'DEPRECATED' })] }),
    ]);

    expect(findings.filter((item) => item.ruleCode.startsWith('GLOSSARY'))).toEqual([]);
  });

  it('is satisfied when the translation uses the term', () => {
    const findings = runQaRules([entry({ sourceValue: 'Course list', value: 'コース一覧', glossaryTerms: [term()] })]);
    expect(findings.filter((item) => item.ruleCode.startsWith('GLOSSARY'))).toEqual([]);
  });

  it('holds a case-sensitive term to its case in the source', () => {
    // `Course` is a term; `course` in the source is not. Firing here would make the termbase
    // unusable for any word that is also an ordinary noun.
    const findings = runQaRules([
      entry({ sourceValue: 'course of action', value: '行動方針', glossaryTerms: [term({ caseSensitive: true })] }),
    ]);

    expect(findings.filter((item) => item.ruleCode.startsWith('GLOSSARY'))).toEqual([]);
  });

  it('requires a do-not-translate term verbatim wherever it appears', () => {
    const shared = { doNotTranslate: true, term: 'LocaleHub', translations: {} };
    const bad = runQaRules([entry({ sourceValue: 'Welcome to LocaleHub', value: 'ロケールハブへようこそ', glossaryTerms: [term(shared)] })]);
    const good = runQaRules([entry({ sourceValue: 'Welcome to LocaleHub', value: 'LocaleHub へようこそ', glossaryTerms: [term(shared)] })]);

    expect(bad.find((item) => item.ruleCode === 'GLOSSARY_TERM_MISSING')?.severity).toBe('ERROR');
    expect(good.filter((item) => item.ruleCode.startsWith('GLOSSARY'))).toEqual([]);
  });

  it('catches the wording the termbase rules out', () => {
    const findings = runQaRules([
      entry({
        sourceValue: 'Course list',
        value: '講座一覧',
        glossaryTerms: [term({ forbiddenTargets: { 'ja-JP': ['講座'] } })],
      }),
    ]);

    const forbidden = findings.find((item) => item.ruleCode === 'GLOSSARY_TERM_FORBIDDEN');
    expect(forbidden?.severity).toBe('ERROR');
    expect(forbidden?.details).toMatchObject({ forbidden: '講座' });
  });

  it('asks the same question when the release check asks it', () => {
    // The release check calls `glossaryFindings` directly instead of the whole rule engine. That is
    // only safe while the two agree, and they stopped agreeing once already: the release check used
    // to not look at the termbase at all, so an approved term was an ERROR on the QA page and
    // invisible to `validate_release` for the same project.
    const candidates = [
      entry({ sourceValue: 'Course list', value: 'モジュール一覧', glossaryTerms: [term()] }),
      entry({ entryId: 'e2', sourceValue: 'Course list', value: '講座一覧', glossaryTerms: [term({ forbiddenTargets: { 'ja-JP': ['講座'] } })] }),
      entry({ entryId: 'e3', sourceValue: 'Course list', value: 'コース一覧', glossaryTerms: [term()] }),
    ];

    for (const candidate of candidates) {
      const throughRules = runQaRules([candidate]).filter((item) => item.ruleCode.startsWith('GLOSSARY'));
      expect(glossaryFindings(candidate)).toEqual(throughRules);
    }
  });

  it('does not let a term in another language fire here', () => {
    const findings = runQaRules([
      entry({
        sourceValue: 'Course list',
        value: 'モジュール一覧',
        glossaryTerms: [term({ translations: { 'ko-KR': '코스' } })],
      }),
    ]);

    expect(findings.filter((item) => item.ruleCode.startsWith('GLOSSARY'))).toEqual([]);
  });
});
