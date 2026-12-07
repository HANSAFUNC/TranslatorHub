import { describe, expect, it } from 'vitest';

import { REMOTE_MCP_TOOL_SCOPES, REMOTE_MCP_TOOLS, remoteToolSchemas } from '../mcp-tools';
import { AGENT_REPORT_SCREEN_MAX } from '../agent-reports';
import { localeDisplayName, resolveLocaleTag } from '../locale';
import { COMMON_LOCALES, localeLabel } from '../locale-catalog';
import { ALL_MCP_SCOPES } from '../roles';
import { toJsonSchema } from '../mcp-schema-export';

/**
 * The registry is what the discovery endpoint, the server and the docs all read, so a mistake here
 * is a mistake in three places at once — and the discovery endpoint describes the contract rather
 * than the running server, which means it cannot notice a tool the server never registered.
 */
describe('the Remote MCP tool registry', () => {
  it('has a schema for every tool', () => {
    for (const name of REMOTE_MCP_TOOLS) {
      expect(remoteToolSchemas[name], name).toBeTruthy();
    }
    expect(Object.keys(remoteToolSchemas).sort()).toEqual([...REMOTE_MCP_TOOLS].sort());
  });

  it('has no duplicate names', () => {
    expect(new Set(REMOTE_MCP_TOOLS).size).toBe(REMOTE_MCP_TOOLS.length);
  });

  it('names only real tools and real scopes in the scope map', () => {
    for (const [name, scopes] of Object.entries(REMOTE_MCP_TOOL_SCOPES)) {
      expect(REMOTE_MCP_TOOLS as readonly string[]).toContain(name);
      for (const scope of scopes ?? []) {
        expect(ALL_MCP_SCOPES as readonly string[]).toContain(scope);
      }
    }
  });

  it('gates the tools that write on the scope the spec requires', () => {
    // §2.2: pushing local changes up and writing platform changes down are separately granted.
    // These two are the whole point of that separation, so they are pinned here rather than left
    // to whoever edits the map next.
    expect(REMOTE_MCP_TOOL_SCOPES.mark_applied).toEqual(['translation.apply']);
    expect(REMOTE_MCP_TOOL_SCOPES.import_translations).toEqual([
      'repository.scan',
      'sync.preview',
      'sync.push',
    ]);
  });

  it('gates upload_screen_mockup on sync.push, because it is repository content going up', () => {
    expect(REMOTE_MCP_TOOL_SCOPES.upload_screen_mockup).toEqual(['sync.push']);
  });

  it('describes upload_screen_mockup with the fields a caller cannot guess', () => {
    type Described = { description?: string; default?: unknown };
    const schema = toJsonSchema(remoteToolSchemas.upload_screen_mockup) as {
      properties: Record<string, Described>;
      required?: string[];
    };

    expect(Object.keys(schema.properties).sort()).toEqual([
      'css',
      // The replica: the page kept whole rather than redrawn. Its description is the only place a
      // caller learns that scripts travel but do not run — and that positions are measured by the
      // browser, so there are no coordinates to hand in.
      'document',
      // The two declarations a caller can make about its own screen, so a page that truly has no
      // artwork — or whose low contrast is the product's own colour choice — can still reach `clean`
      // and be used as a delivery gate.
      'expect_no_contrast',
      'expect_no_images',
      'expect_short_page',
      'frames',
      'height',
      'html',
      'image_base64',
      'locale',
      'markers',
      'mime_type',
      'name',
      'namespace',
      'platform',
      'project_id',
      'replace',
      'theme',
      'ui',
      'width',
    ]);

    // The five inputs, and the sentence that says they are exclusive. A caller that sends two of
    // them gets a 422 whose wording is identical on the REST route, so it is worth pinning here.
    expect(schema.properties.html!.description).toContain('只解析');
    expect(schema.properties.html!.description).toContain('五选一');
    // The two halves of a whole page, which is what a caller who wants a replica has to know before
    // it sends one: what "no scripts" means for the data on it, and that it does not measure anything.
    expect(schema.properties.html!.description).toContain('整页');
    expect(schema.properties.document!.description).toContain('data-key');
    expect(schema.properties.document!.description).toContain('不跑脚本');
    expect(schema.properties.document!.description).toContain('动态数据除外');
    expect(schema.properties.namespace!.description).toContain('ui.root.namespace');
    // The two fields that decide whether a transcribed screen looks like the app or like a grey
    // wireframe: the stylesheet its colours live in, and the brand colour it does not carry.
    expect(schema.properties.css!.description).toContain('globals.css');
    expect(schema.properties.theme!.description).toContain('accent');
    // A board of states is the other half of "which screen is this?": the states have to be named,
    // and the caller has to know that frames replace the single-screen inputs rather than joining them.
    expect(schema.properties.frames!.description).toContain('多个状态');
    expect(schema.properties.frames!.description).toContain('不要再传');

    // Markers are fractions of the image, and a caller that assumes pixels produces a sketch whose
    // markers all sit in one corner. The description is the only place it can learn otherwise.
    expect(schema.properties.markers!.description).toContain('0~1');
    expect(schema.properties.markers!.description).toContain('不是像素');
    // A default the caller cannot see is the failure mode this whole file exists for: `platform`
    // decides whether the markers find their keys at all, and `replace` decides whether a second
    // upload of the same screen overwrites it or is refused.
    expect(schema.properties.platform!.description).toContain('默认 web');
    expect(schema.properties.replace!.default).toBe(true);
    expect(schema.properties.name!.description).toContain('替换');
    // The format is read from the bytes, so declaring it is optional and cannot do harm.
    expect(schema.required ?? []).not.toContain('mime_type');
  });

  it('describes mark_applied as a write, with the version each item claims to have written', () => {
    const shape = remoteToolSchemas.mark_applied.shape;
    expect(Object.keys(shape).sort()).toEqual(['dry_run', 'git_branch', 'git_commit', 'items', 'project_id']);
    // The version is what makes the staleness check possible, so the field has to exist even
    // though the schema cannot require it without breaking a caller that legitimately omits it.
    expect(Object.keys(shape.items.element.shape).sort()).toEqual([
      'file_path',
      'key',
      'locale',
      'platform',
      'translation_version_id',
    ]);
  });

  /**
   * The feedback loop: one tool every Agent calls at wrap-up, two the platform team calls back.
   *
   * They are pinned together because the loop only closes if all three hold. A report that cannot be
   * filed never reaches anybody; a queue nobody can read or mark leaves the reports exactly where
   * they were — in a table, unanswered. Each assertion below is one of the ways the loop breaks.
   */
  it('registers the feedback tools, and the write side is open to every authenticated token', () => {
    expect(REMOTE_MCP_TOOLS).toContain('report_session');
    expect(REMOTE_MCP_TOOLS).toContain('get_agent_reports');
    expect(REMOTE_MCP_TOOLS).toContain('update_agent_report');

    // The defining absence, and the reason this tool is in no other test in this file: every other
    // write carries a scope, and a scope the default token lacks would keep the very Agent that hit
    // the wall from reporting it — the loop would never ring. The organization comes from the token.
    expect(REMOTE_MCP_TOOL_SCOPES.report_session).toBeUndefined();
    // The two maintenance tools are gated on `actor.isPlatformAdmin` inside the handler rather than
    // on a scope: the read crosses every tenant, and no organization-scoped value should grant that.
    expect(REMOTE_MCP_TOOL_SCOPES.get_agent_reports).toBeUndefined();
    expect(REMOTE_MCP_TOOL_SCOPES.update_agent_report).toBeUndefined();
  });

  it('takes a closing report with the summary required and the issue count capped', () => {
    const schema = remoteToolSchemas.report_session;
    const issue = { kind: 'ui', tool: 'upload_screen_mockup', title: '标记点落在画布外', detail: 'y=4.64 画到了画布外' };
    const report = (over: Record<string, unknown>) =>
      schema.safeParse({ summary: '收尾：导完 12 个 key，还剩 3 屏没传', ...over });

    // A session that went fine still files: the summary is the part that is always written, and it is
    // what gives the issues of the next report their context.
    expect(report({}).success).toBe(true);
    expect(report({ issues: [] }).success).toBe(true);
    expect(report({ issues: [issue] }).success).toBe(true);
    // Without a summary it is not a report.
    expect(schema.safeParse({ issues: [issue] }).success).toBe(false);
    expect(report({ summary: '' }).success).toBe(false);
    // 21 issues is a runaway caller, not a bigger report. The domain refuses the same count, and this
    // says so by field name before the call travels anywhere to find out.
    expect(report({ issues: Array.from({ length: 20 }, () => issue) }).success).toBe(true);
    expect(report({ issues: Array.from({ length: 21 }, () => issue) }).success).toBe(false);
    // The fields that define an issue are required one by one; a missing one is refused where it is.
    for (const missing of ['kind', 'tool', 'title', 'detail'] as const) {
      expect(report({ issues: [{ ...issue, [missing]: undefined }] }).success, missing).toBe(false);
    }
  });

  it('closes the two enums an Agent chooses from, and takes null for what it did not set', () => {
    const schema = remoteToolSchemas.report_session;
    const issue = (over: Record<string, unknown>) =>
      schema.safeParse({ summary: '收尾', issues: [{ kind: 'ui', tool: 't', title: 'x', detail: 'y', ...over }] });

    for (const kind of ['ui', 'omission']) expect(issue({ kind }).success, kind).toBe(true);
    // The wire is lowercase and the column is not; `'UI'` arriving here would be the column's spelling.
    for (const kind of ['UI', 'omission ', 'other']) expect(issue({ kind }).success, kind).toBe(false);

    for (const severity of ['blocker', 'friction', 'nit']) expect(issue({ severity }).success, severity).toBe(true);
    // The domain lent `severity` a length constant only because no severity type existed there; this is
    // the layer where it is a closed set, so free text stops here rather than being stored as prose.
    expect(issue({ severity: 'critical' }).success).toBe(false);
    expect(issue({ severity: 'blocker ' }).success).toBe(false);

    // Every caller-controlled text field has a ceiling here, `screen` included: it is agent-typed free
    // text — the one field of the fingerprint that is — and it spent two rounds being the field nothing
    // bounded. The domain cuts it like the title; the wire refuses it before the call travels.
    expect(issue({ screen: 'x'.repeat(AGENT_REPORT_SCREEN_MAX) }).success).toBe(true);
    expect(issue({ screen: 'x'.repeat(AGENT_REPORT_SCREEN_MAX + 1) }).success).toBe(false);

    // An Agent filling its JSON from a template emits `null` for everything it is not filling in. The
    // domain folds those to absent already, so a schema that refused them would be the one place a
    // whole report is lost — over a field the caller never meant to set.
    expect(
      schema.safeParse({
        summary: '收尾',
        project_id: null,
        session_id: null,
        issues: [
          {
            kind: 'omission',
            tool: 'import_translations',
            title: 'x',
            detail: 'y',
            error_code: null,
            screen: null,
            severity: null,
            input: null,
            response: null,
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('filters the maintenance read and lets triage set only the three statuses', () => {
    const read = remoteToolSchemas.get_agent_reports;
    expect(read.safeParse({}).success).toBe(true);
    expect(read.safeParse({ status: 'open', kind: 'ui', limit: 20 }).success).toBe(true);
    // `null` from a template means "the default", not a malformed filter.
    expect(read.safeParse({ status: null, kind: null, limit: null }).success).toBe(true);
    expect(read.safeParse({ status: 'closed' }).success).toBe(false);
    expect(read.safeParse({ kind: 'UI' }).success).toBe(false);

    const triage = remoteToolSchemas.update_agent_report;
    const set = (status: string) => triage.safeParse({ fingerprint: 'a'.repeat(32), status });
    for (const status of ['open', 'fixed', 'wontfix']) expect(set(status).success, status).toBe(true);
    for (const status of ['FIXED', 'done', '']) expect(set(status).success, status).toBe(false);
    // The fingerprint is the whole address of the change: without it there is no group to move.
    expect(triage.safeParse({ status: 'fixed' }).success).toBe(false);
    expect(triage.safeParse({ fingerprint: 'a'.repeat(32), status: 'fixed', note: null }).success).toBe(true);
  });

  it('names the fields of the three feedback tools', () => {
    // Pinned like `mark_applied` above: a field added here is a field every caller grows, and one
    // dropped is a capability the tool silently stops having.
    expect(Object.keys(remoteToolSchemas.report_session.shape).sort()).toEqual([
      'issues',
      'project_id',
      'session_id',
      'summary',
    ]);
    expect(Object.keys(remoteToolSchemas.get_agent_reports.shape).sort()).toEqual(['kind', 'limit', 'status']);
    expect(Object.keys(remoteToolSchemas.update_agent_report.shape).sort()).toEqual(['fingerprint', 'note', 'status']);
  });

  it('tells an Agent when to file a report, what belongs in one, and what does not', () => {
    // The description is the deliverable: it is what an Agent reads before deciding whether this call
    // is part of its job, so the sentences it has to contain are pinned here rather than trusted.
    const description = remoteToolSchemas.report_session.description ?? '';

    // Who is reading. An Agent's transcript is normally written for the person it worked for, and a
    // report written for that reader is one the maintenance side cannot act on.
    expect(description).toContain('给平台的反馈通道');
    expect(description).toContain('不是给用户');
    // When: every wrap-up, including the ones that went fine — the summary is half the contract.
    expect(description).toContain('收尾');
    expect(description).toContain('即使一切顺利');
    // What, in the words an Agent recognises its own problem in.
    expect(description).toContain('UI 问题');
    expect(description).toContain('遗漏');
    expect(description).toContain('界面还原不对');
    expect(description).toContain('该传的屏没传');
    expect(description).toContain('该导的 key 没导');
    // What not: the two kinds of report that would fill the queue with work the platform cannot do.
    expect(description).toContain('不要报');
    expect(description).toContain('用户的业务问题');
    expect(description).toContain('别的产品的 bug');
    // The evidence, which is the difference between a fixable report and a complaint.
    expect(description).toContain('原始输入');
    expect(description).toContain('平台的返回');
    // The optional project, said out loud, so a caller with no project still files.
    expect(description).toContain('project_id');
  });

  it('says the maintenance tools are platform-side, grouped by fingerprint, and group-wide', () => {
    const read = remoteToolSchemas.get_agent_reports.description ?? '';
    expect(read).toContain('只对平台侧开放');
    // Grouping and recurrence are why the read is usable at all: ten reports of one wall is a line.
    expect(read).toContain('指纹');
    expect(read).toContain('出现次数');
    // What the line carries beside the issue: the wrap-up of the newest sighting, which is the whole
    // reason the write side insists a report has one. And what the read does *not* surface — a clean
    // session's report is stored but not listed — so that an empty answer is not read as "nobody filed".
    expect(read).toContain('summary');
    expect(read).toContain('按会话');
    // The count a maintenance agent works from is in each field's own description, not only here.
    expect(remoteToolSchemas.get_agent_reports.shape.status.description).toContain('默认');
    expect(remoteToolSchemas.update_agent_report.shape.fingerprint.description).toContain('指纹');

    const triage = remoteToolSchemas.update_agent_report.description ?? '';
    expect(triage).toContain('只对平台侧开放');
    // The surprise this sentence exists to prevent: the change lands in every organization, not only in
    // the one whose report the reader happened to open.
    expect(triage).toContain('所有组织');
    expect(triage).toContain('整个指纹');
    // Triage's two silent outcomes, both of which the caller has to be told about: a fingerprint that
    // matched nothing answers `updated: 0` with no error, and a note-less call clears the note.
    expect(triage).toContain('updated');
    expect(triage).toContain('覆盖');
  });
});

/**
 * Matching an incoming tag to what the project already has.
 *
 * The case that matters is the ordinary iOS layout: the repository holds `zh-Hans.lproj` while the
 * project's source locale is `zh-CN`. Before this, the platform created a second Chinese locale,
 * and because the code no longer equalled `sourceLocale` the import was not treated as source at
 * all — no source versions, no reference text, silently.
 */
describe('resolveLocaleTag', () => {
  it('prefers an exact match', () => {
    expect(resolveLocaleTag('zh-CN', ['zh-CN', 'en-US'])).toEqual({ code: 'zh-CN', reason: 'exact' });
  });

  it('treats a script and a region as the same Chinese', () => {
    expect(resolveLocaleTag('zh-Hans', ['zh-CN', 'en-US'])).toEqual({ code: 'zh-CN', reason: 'equivalent' });
    expect(resolveLocaleTag('zh-CN', ['zh-Hans', 'en-US'])).toEqual({ code: 'zh-Hans', reason: 'equivalent' });
    expect(resolveLocaleTag('zh-Hant', ['zh-TW'])).toEqual({ code: 'zh-TW', reason: 'equivalent' });
  });

  it('does not confuse Simplified with Traditional', () => {
    // The expensive mistake this rule exists to prevent.
    expect(resolveLocaleTag('zh-Hant', ['zh-CN'])).toEqual({ code: 'zh-Hant', reason: 'new' });
  });

  it('reads a bare language as the only locale that speaks it', () => {
    expect(resolveLocaleTag('ja', ['ja-JP', 'en-US'])).toEqual({ code: 'ja-JP', reason: 'equivalent' });
    expect(resolveLocaleTag('en', ['en-US'])).toEqual({ code: 'en-US', reason: 'equivalent' });
  });

  it('refuses to guess when more than one locale could be meant', () => {
    const resolution = resolveLocaleTag('zh', ['zh-CN', 'zh-TW']);
    expect(resolution.reason).toBe('ambiguous');
    expect(resolution.candidates).toEqual(['zh-CN', 'zh-TW']);
    expect(resolveLocaleTag('en', ['en-US', 'en-GB']).reason).toBe('ambiguous');
  });

  it('treats a language the project has never seen as new', () => {
    expect(resolveLocaleTag('fr-FR', ['en-US', 'ja-JP'])).toEqual({ code: 'fr-FR', reason: 'new' });
    expect(resolveLocaleTag('ko-KR', [])).toEqual({ code: 'ko-KR', reason: 'new' });
  });

  it('canonicalises the code it returns', () => {
    expect(resolveLocaleTag('fr-fr', []).code).toBe('fr-FR');
  });
});

describe('localeDisplayName', () => {
  it('names the languages in Chinese, because the product is', () => {
    expect(localeDisplayName('zh-CN')).toBe('简体中文（中国）');
    expect(localeDisplayName('zh-TW')).toBe('繁体中文（台湾）');
    expect(localeDisplayName('ja-JP')).toBe('日语');
    expect(localeDisplayName('ko-KR')).toBe('韩语');
    expect(localeDisplayName('fr-FR')).toBe('法语（法国）');
    // The region is added only where it distinguishes: `en-US` and `en-GB` must not read alike.
    expect(localeDisplayName('en-US')).toBe('英语（美国）');
    expect(localeDisplayName('en-GB')).toBe('英语（英国）');
  });

  it('falls back to the tag for a locale outside the catalog', () => {
    // Better a code than a blank cell — the catalog is a convenience, not a constraint.
    expect(localeDisplayName('haw-US')).toBe('haw-US');
  });

  it('does not label two locales of one language identically', () => {
    const seen = new Map<string, string>();
    for (const entry of COMMON_LOCALES) {
      const label = localeLabel(entry);
      const previous = seen.get(label);
      // Two entries may share a label only if they also share the language and its region — which
      // is what `localeLabel` guards against by appending the region. In Chinese this is the check
      // that catches `en-US` and `en-GB` both rendering as 英语.
      if (previous) expect(previous.split('-')[0]).not.toBe(entry.code.split('-')[0]);
      seen.set(label, entry.code);
    }
  });

  it('labels every catalog entry in Chinese', () => {
    for (const entry of COMMON_LOCALES) {
      const label = localeLabel(entry);
      expect(label, entry.code).not.toBe(entry.native);
      // A CJK character, or a Latin name for a language Chinese has no word for — either way, not
      // the language's own script.
      expect(/[\u4e00-\u9fff]/.test(label) || /^[A-Za-z]/.test(label), `${entry.code} → ${label}`).toBe(true);
    }
  });

  it('falls back to the tag rather than showing nothing', () => {
    expect(localeDisplayName('xx-QQ')).toBe('xx-QQ');
  });
});
