import { z } from 'zod';
import { CONTROL_CATEGORIES, controlCategorySchema } from './mockup-control';
import { MAX_TRANSLATION_OPTIONS, MIN_TRANSLATION_OPTIONS } from './translation-style';
import { McpScope } from './roles';
import { localeTagSchema, platformSchema } from './schemas';
import { MAX_MARKERS_PER_MOCKUP, MAX_MOCKUP_BYTES, MAX_MOCKUP_REQUEST_BYTES, markerSchema } from './mockup';
import { MAX_UI_HTML_CHARS, MAX_MOCKUP_FRAMES, uiSpecSchema, uiThemeSchema } from './ui-spec';
import { MAX_DOCUMENT_CHARS } from './mockup-document';
import {
  AGENT_REPORT_CODE_MAX,
  AGENT_REPORT_DETAIL_MAX,
  AGENT_REPORT_MAX_ISSUES,
  AGENT_REPORT_SCREEN_MAX,
  AGENT_REPORT_SUMMARY_MAX,
  AGENT_REPORT_TITLE_MAX,
  AGENT_REPORT_TOOL_MAX,
  type AgentIssueKind,
  type AgentIssueStatusValue,
} from './agent-reports';

/**
 * Canonical registry of the Remote MCP's tools. Shared by the server, the API's discovery
 * endpoint and the documentation generator so that all three stay in sync (spec §6.4).
 *
 * There is no local registry: the platform exposes exactly one MCP, and work on a developer's
 * checkout is the CLI's job rather than an MCP server's. See `docs/MCP.md`.
 */

/**
 * Resources the Remote MCP registers that are not per-skill.
 *
 * Listed here so the discovery endpoint and the server cannot disagree: the endpoint used to
 * advertise six `localehub://projects/...` resources that neither server ever registered.
 */
export const REMOTE_MCP_RESOURCES = [
  'localehub://qa-rules',
  'localehub://import-guide',
  // The sketch flow is a separate guide rather than a section of the import guide: an agent
  // asked to put a screen in front of the translators is not importing anything, and the rules
  // it needs (the `ui` element tree, the screen's identity) share nothing with `.strings` parsing.
  'localehub://screen-sketch-guide',
] as const;

/**
 * Hand-written prompts the Remote MCP registers.
 *
 * The per-skill prompts (`skill-<slug>`) are generated from what an organization has published, so
 * they are not listed here — read `localehub://skills` for those.
 */
export const REMOTE_MCP_PROMPTS = [
  'review-localization-changes',
  'fix-translation-issues',
  'import-localization-files',
  'upload-screen-sketch',
  // The step before the upload: know which screens exist at all. It is also a reserved name, so a
  // published skill cannot take it.
  'map-app-screens',
] as const;

export const REMOTE_MCP_TOOLS = [
  'create_project',
  'import_translations',
  'list_projects',
  'get_project',
  'list_project_locales',
  'search_translation_keys',
  'get_translation_entry',
  'get_glossary',
  'upsert_glossary_terms',
  'extract_glossary_candidates',
  'import_glossary_terms',
  'search_translation_memory',
  'translate_entries',
  'review_translation_entries',
  'get_qa_issues',
  'update_translation_draft',
  'submit_review',
  'get_project_sync_status',
  'get_pending_platform_changes',
  'mark_applied',
  'validate_release',
  'upload_screen_mockup',
  // Reading screens back. The report and the markers used to exist only in the upload's response —
  // checking what is on the platform meant uploading the same page again, which replaces it. These two
  // are the read half: the list (what screens exist, what each one flagged) and one screen with its
  // resolved markers.
  'list_screen_mockups',
  'get_screen_mockup',
  // The other half of "没有遗漏文案": a screen says which keys it shows, and this says which keys no
  // screen shows. Together they are the only reconciliation the platform can actually perform, and
  // without it nobody notices a whole screen that was never uploaded.
  'get_screen_coverage',
  // The three that close the loop: every session ends with a report, and the platform team reads and
  // triages what accumulates. They sit last because they are the one pair of directions here — out
  // and back — that is about the platform's own friction rather than an organization's translations.
  'report_session',
  'get_agent_reports',
  'update_agent_report',
] as const;
export type RemoteMcpTool = (typeof REMOTE_MCP_TOOLS)[number];

/**
 * The scope each tool requires, mirroring the `@RequireScopes` on the REST route that does the
 * same job. A tool with no entry needs no scope — what stands in its place is a role the handler
 * asserts, or, for the maintenance pair below, `withPlatformStaff` in the domain rather than any
 * check in the handler at all.
 *
 * The MCP server enforced roles but no scopes at all: a token issued for `project.read` alone could
 * call `import_translations` and write. That made every scope a decoration on the one surface where
 * the spec leans on them hardest — §2.2 requires `sync.push` and `translation.apply` to be
 * separately granted, and `mark_applied` is precisely the operation `translation.apply` exists for.
 */
export const REMOTE_MCP_TOOL_SCOPES: Partial<Record<RemoteMcpTool, McpScope[]>> = {
  // scan → preview → push, the three REST routes this tool replaces.
  import_translations: [McpScope.REPOSITORY_SCAN, McpScope.SYNC_PREVIEW, McpScope.SYNC_PUSH],
  review_translation_entries: [McpScope.TRANSLATION_REVIEW],
  update_translation_draft: [McpScope.TRANSLATION_WRITE],
  mark_applied: [McpScope.TRANSLATION_APPLY],
  // Repository → platform, like `import_translations`: the caller is handing over what it read from
  // the checkout, and the mockup is part of that reading. It is not a translation write (nothing a
  // translator would type) and not an apply (nothing is written into anyone's repository), so the
  // scope that already means "put local content on the platform" is the right one.
  upload_screen_mockup: [McpScope.SYNC_PUSH],
  // A separate scope from `glossary.read` on purpose: reading the termbase tells you what the words
  // are, writing it tells everybody else what they will be.
  upsert_glossary_terms: [McpScope.GLOSSARY_WRITE],
  // Read-only — it writes nothing, and what it would write is proposed through `upsert_glossary_terms`
  // — but gated on `glossary.read` rather than nothing at all: it is the most expensive read in the
  // product (every key in the project, then a count across every translation).
  extract_glossary_candidates: [McpScope.GLOSSARY_READ],
  import_glossary_terms: [McpScope.GLOSSARY_WRITE],
  // `report_session` is absent on purpose. It is not the only write missing from this map —
  // `create_project`, `translate_entries` and `submit_review` are gated by a role instead — but it is
  // the only one missing *for the caller's sake*. Every other write here is work *for* the
  // organization, so a scope says who may do it; this one is the organization's Agent telling the
  // platform where the platform got in its way, and a scope — or a role — the token lacks is exactly
  // what would silence the caller that hit the wall. The organization comes from the token; there is
  // nothing else to authorize.
  //
  // The two maintenance tools are absent for the opposite reason. There is no scope that could
  // grant them: the read crosses every tenant, and the gate is inherited from `withPlatformStaff`
  // in the domain rather than checked in these handlers. That seam exists precisely so the RLS
  // bypass (`SET LOCAL app.bypass_rls = on`, which PostgreSQL lets anyone set) has one guarded
  // entrance — a handler that read the platform-wide rows directly would not have the gate at all.
};

export const remoteToolSchemas = {
  /**
   * Bootstrap: the two tools that let an agent set a project up from a repository it can read.
   *
   * The platform cannot see the developer's disk, so the agent reads the language files with its
   * own tools and hands the content over. That is why these are Remote MCP tools rather than a
   * server-side importer: the only party that can read the checkout is the agent.
   */
  create_project: z.object({
    name: z.string().min(1).max(120).describe('项目名'),
    source_locale: localeTagSchema.describe(
      '源语言。必填且此后无法修改：平台没有改 sourceLocale 的工具。选错只能重建项目——所以先确认仓库里的源语言目录叫什么，再决定用哪个标签。',
    ),
    locales: z
      .array(localeTagSchema)
      .max(50)
      .optional()
      .describe('目标语言列表，源语言会自动加入。推导自仓库里实际存在的语言目录。'),
    platforms: z
      .array(platformSchema)
      .max(5)
      .optional()
      .describe(
        "项目涉及的端，默认 ['web']。必须与稍后导入时传的 platform、以及 .localehub/config.yaml 里的 platform 一致——platform 是 key 身份的一部分。",
      ),
    description: z.string().max(2000).optional().describe('项目描述'),
    locales_dir: z
      .string()
      .max(200)
      .optional()
      .describe('仓库里语言文件的目录（如 "locales" 或 "ios/Resources"）；只影响返回的配置文件内容'),
  }),
  import_translations: z.object({
    project_id: z.string().describe('目标项目 id（list_projects 可取）'),
    files: z
      .array(
        z.object({
          path: z.string().min(1).describe('仓库里的相对路径，仅作标识，不参与 key 身份'),
          locale: localeTagSchema.describe(
            '该文件的语言，按仓库里的实际目录填（zh-Hans.lproj 就传 zh-Hans）。等价标签会归入项目已有的语言（zh-Hans → zh-CN、en → en-US）；项目没有的语言 **Agent 不能让它自动新增**——会以 POLICY_VIOLATION 拒绝，请项目管理员先在「项目设置」里添加，或用 create_project 的 locales 一次声明。人通过 UI/CLI 导入时仍会自动新增。两者都会在 expansion 里报告；只有无法判断时（项目同时有 zh-CN 和 zh-TW 而来的是 zh）才会拒绝。',
          ),
          platform: platformSchema
            .default('web')
            .describe(
              "该文件的端。默认是 web：iOS 请传 'ios'，Android 传 'android'，多端共用文案传 'universal'。platform 是 key 身份的一部分，必须与 .localehub/config.yaml 里映射的 platform 一致；项目没声明这个端时，Agent 会收到 POLICY_VIOLATION（请管理员添加，或用 create_project 的 platforms 声明），人的导入仍会自动加上。",
            ),
          namespace: z
            .string()
            .max(255)
            .optional()
            .describe(
              '命名空间，默认空。同一端下有多张字符串表时必须用它区分（iOS 的 Localizable / InfoPlist / LaunchScreen）——key 身份里没有文件路径，不区分就会互相覆盖。',
            ),
          entries: z
            .array(
              z
                .object({ key: z.string().min(1).max(512).describe('键名'), value: z.string().describe('该语言的文本') })
                .describe('一条 key/value'),
            )
            .min(1)
            .max(20000)
            .describe(
              '本文件的全部条目。schema 允许到 20000，批量写入本身有 60 秒预算（实测一个 10,400 条的项目按每批 800 全部通过）——' +
              '真正的限制是请求体——这个工具跑在 MCP 传输的 4 MB 上限上（仓库扫描走 REST 那条路才是 8 MB），所以按体积分批，不要按条数硬拆；' +
              '超时整批回滚，减小批次重跑即可。',
            ),
        }),
      )
      .min(1)
      .max(500)
      .describe(
        '要导入的文件列表。按「文件 × 语言」拆开。每批多大由体积决定：批量写入有 60 秒预算（实测 10,400 条按每批 800 全部通过），' +
          '真正的上限是请求体，所以几千条一批没问题，别按 300~400 硬拆。',
      ),
    confirm: z
      .boolean()
      .default(false)
      .describe('默认 false = 只报告会写入什么，不落库。先跑 dry run 核对 isSource 与条目数，再传 true。'),
  }),
  list_projects: z.object({}).describe('列出当前 Token 可访问的项目；只返回你自己的，不会看到别人的'),
  get_project: z.object({ project_id: z.string().describe('项目 id') }),
  list_project_locales: z
    .object({ project_id: z.string().describe('项目 id') })
    .describe('读项目的语言列表。导入前先调它拿到确切的 locale 代码（含 sourceLocale），不要猜。'),
  search_translation_keys: z.object({
    project_id: z.string(),
    query: z
      .string()
      .optional()
      .describe('关键词：匹配 key 名、原文（任意版本）与当前译文，不区分大小写；省略则按其他条件列出'),
    locale: localeTagSchema.optional(),
    status: z.enum(['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'STALE', 'UNTRANSLATED']).optional(),
    platform: platformSchema.optional(),
    limit: z.number().int().positive().max(200).default(50),
    cursor: z.string().optional(),
  }),
  list_screen_mockups: z.object({
    project_id: z.string(),
    platform: platformSchema.optional().describe('只看这个端'),
    limit: z.number().int().positive().max(200).default(50).describe('最多返回多少屏（默认 50）'),
  }),
  get_screen_mockup: z.object({
    project_id: z.string(),
    name: z.string().max(200).optional().describe('屏幕名（同端同名唯一）；与 mockup_id 二选一'),
    mockup_id: z.string().uuid().optional().describe('屏幕 id（list_screen_mockups 可取）；与 name 二选一'),
    locale: localeTagSchema.optional().describe('标记译文要取哪个语言；省略表示只取原文'),
    include_document: z
      .boolean()
      .default(false)
      .describe('连同平台存下来的页面一起返回（frames[].html）；要逐字节核对或离线复查时再打开，通常不需要'),
  }),
  get_screen_coverage: z.object({
    project_id: z.string(),
    /** Narrow to one end's screens. Omitted means every screen of the project. */
    platform: platformSchema.optional(),
    /** How many of the unscreened keys to return. The counts are always the whole project's. */
    limit: z.number().int().positive().max(200).default(50),
  }),
  get_translation_entry: z.object({ project_id: z.string(), key: z.string(), locale: localeTagSchema }),
  get_glossary: z.object({
    project_id: z.string(),
    locale: localeTagSchema
      .optional()
      .describe('只返回在该语言适用的词条，并带上该语言的译法与禁用说法；省略则返回全部（每条带 scope 与 status）'),
  }),
  import_glossary_terms: z.object({
    project_id: z.string().describe('项目 id'),
    terms: z
      .array(
        z.object({
          term: z.string().min(1).max(200).describe('原文词'),
          translations: z
            .record(localeTagSchema, z.string())
            .optional()
            .describe('语言 → 译法；不确定就省略，落成「有词条、没有译法」的待补状态，不会失败'),
          case_sensitive: z.boolean().optional().describe('这个词是否区分大小写，默认否'),
          do_not_translate: z.boolean().optional().describe('任何语言都保持原文（产品名、缩写）'),
          forbidden_targets: z
            .record(localeTagSchema, z.array(z.string().max(200)))
            .optional()
            .describe('语言 → 不要译成的说法'),
          note: z.string().max(500).optional().describe('给译者的说明：为什么这么译'),
        }),
      )
      .min(1)
      .max(2000)
      .describe('整份词表。按 term 覆盖，同一个词第二次导入不会留下两条'),
    status: z
      .enum(['DRAFT', 'APPROVED'])
      .default('DRAFT')
      .describe(
        '落成什么状态。默认 DRAFT——违反它只算警告，出在发布前校验里但不挡住发布。APPROVED 会让违反它的译文挡住发布，' +
          '因此需要 PROJECT_MANAGER 角色：导入现成词表的人通常确实知道这些词已经定过，但那是他要声明的事，不是默认。',
      ),
  }),
  extract_glossary_candidates: z.object({
    project_id: z.string().describe('项目 id'),
    min_keys: z
      .number()
      .int()
      .min(2)
      .max(50)
      .default(3)
      .describe('一个说法至少出现在几条 key 里才算候选。默认 3；调到 2 会多出很多只出现两次的巧合'),
    limit: z.number().int().min(1).max(200).default(60).describe('最多返回多少条候选'),
  }),
  upsert_glossary_terms: z.object({
    project_id: z.string().describe('项目 id'),
    terms: z
      .array(
        z.object({
          term: z.string().min(1).max(200).describe('原文词'),
          translations: z.record(localeTagSchema, z.string()).optional().describe('语言 → 译法；不确定就不要填'),
          case_sensitive: z.boolean().optional().describe('这个词是否区分大小写，默认否'),
          do_not_translate: z.boolean().optional().describe('任何语言都保持原文（产品名、缩写）'),
          note: z.string().max(500).optional().describe('给译者的说明：为什么这么译'),
        }),
      )
      .min(1)
      .max(200)
      .describe('要提的词条。已定稿的词条不会被改动，会被列在 untouched 里'),
  }),
  search_translation_memory: z.object({
    project_id: z.string(),
    query: z.string().min(1),
    locale: localeTagSchema.optional(),
    limit: z.number().int().positive().max(50).default(10),
  }),
  translate_entries: z
    .object({
      project_id: z.string(),
      entry_ids: z.array(z.string()).min(1).max(200).optional(),
      /** Keys to translate, for strings with no entry in the target locale yet. Entry created on write. */
      keys: z
        .array(z.object({ key: z.string().min(1), namespace: z.string().max(200).optional() }))
        .min(1)
        .max(200)
        .optional()
        .describe('要翻译的 Key（还没有条目的字符串）。传了 entry_ids 就不必传它'),
      target_locales: z.array(localeTagSchema).min(1),
    provider: z.literal('pi').optional().describe('只有 pi 一个 provider；留着这个字段是为了让旧调用方收到明确的拒绝，而不是被静默换成别的模型'),
    write_drafts: z.boolean().default(true),
    style: z
      .string()
      .max(260)
      .optional()
      .describe(
        '译文的语气：concise（简短）/ playful（幽默）/ formal（正式）/ default（默认），' +
          '或 custom:<说明> 自定义（例如 custom:偏口语、像客服说话）。不认识的写法会被拒绝并列出可用的值',
      ),
    options: z
      .number()
      .int()
      .min(MIN_TRANSLATION_OPTIONS)
      .max(MAX_TRANSLATION_OPTIONS)
      .default(MIN_TRANSLATION_OPTIONS)
        .describe(`返回几条候选译文：${MIN_TRANSLATION_OPTIONS}–${MAX_TRANSLATION_OPTIONS}，默认 ${MIN_TRANSLATION_OPTIONS}。第 1 条按 write_drafts 写成草稿，其余在 results[].options 里`),
      /** Write exactly this value instead of generating again — the candidate the caller chose. */
      chosen: z.string().max(10_000).optional().describe('你选中的那一条候选：传了就按它写草稿，不再调模型'),
      /**
       * Restrict the translation to keys whose copy sits on a control of one of these categories.
       * The list is offered from the same taxonomy `get_screen_mockup` groups markers by.
       */
      categories: z
        .array(controlCategorySchema)
        .min(1)
        .max(10)
        .optional()
        .describe(
          `只翻译显示在这些控件分类里的 Key（分类见 get_screen_mockup 的 categories / markers[].category）：` +
            CONTROL_CATEGORIES.map((entry) => `${entry.id} ${entry.label}`).join(' / ') +
            '。同一 Key 出现在多类控件下时任一命中即翻译；没有 UI 页面标记的 Key 在这个过滤打开时不翻译',
        ),
    })
    .refine((body) => Boolean(body.entry_ids?.length || body.keys?.length), {
      message: '传 entry_ids 或 keys，至少一个',
      path: ['entry_ids'],
    }),
  review_translation_entries: z.object({
    project_id: z.string().describe('项目 id'),
    entry_ids: z.array(z.string()).min(1).max(500).describe('条目 id（search_translation_keys 可取）'),
    locales: z.array(localeTagSchema).optional().describe('只处理这些语言；省略表示全部'),
    decision: z.enum(['APPROVE', 'REJECT']).describe('审核决定。需要 REVIEWER 角色——Agent 通常没有，会被拒绝'),
    comment: z.string().optional().describe('审核备注'),
  }),
  get_qa_issues: z.object({
    project_id: z.string(),
    locale: localeTagSchema.optional(),
    severity: z.enum(['ERROR', 'WARNING', 'INFO']).optional(),
    limit: z.number().int().positive().max(200).default(50),
  }),
  update_translation_draft: z.object({
    project_id: z.string().describe('项目 id'),
    key: z.string().describe('键名'),
    locale: localeTagSchema.describe('目标语言'),
    value: z.string().describe('新的译文文本；会写成新版本，不覆盖历史'),
    expected_revision: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('乐观并发：传当前 revision，若期间被人改过则报 409 而不是盲目覆盖'),
  }),
  submit_review: z.object({
    project_id: z.string(),
    entry_ids: z.array(z.string()).min(1),
    locales: z.array(localeTagSchema).optional(),
    comment: z.string().optional(),
  }),
  get_project_sync_status: z.object({ project_id: z.string() }),
  get_pending_platform_changes: z.object({
    project_id: z.string().describe('项目 id'),
    locale: localeTagSchema.optional().describe('只看这些语言；省略表示全部'),
    status: z
      .enum(['DRAFT', 'PENDING_REVIEW', 'APPROVED'])
      .default('APPROVED')
      .describe('取哪些审核状态的译文，默认只看已审核的。未审核的草稿写入仓库需要组织开启 allowDraftApply'),
    since_revision: z.number().int().nonnegative().optional().describe('只取该 revision 之后的变更（断点续传）'),
    limit: z.number().int().positive().max(500).default(100).describe('最多返回多少条'),
  }),
  /**
   * The other half of `get_pending_platform_changes`.
   *
   * An agent that reads approved changes and writes them into the checkout has to be able to say
   * so, or the platform keeps offering the same work and `validate_release` keeps counting it as
   * outstanding. This is a claim about a machine the platform cannot see — the same claim a CLI
   * apply report makes — so each item names the version that was written, and a version the
   * platform has since superseded is refused instead of marked.
   */
  mark_applied: z.object({
    project_id: z.string().describe('项目 id'),
    items: z
      .array(
        z
          .object({
            key: z.string().min(1).describe('键名'),
            locale: localeTagSchema.describe('语言'),
            platform: platformSchema.describe('端。要与导入/仓库配置里用的一致，否则找不到这条 key'),
            file_path: z.string().max(500).optional().describe('写到了哪个文件，仅作记录'),
            translation_version_id: z
              .string()
              .optional()
              .describe(
                '你实际写入的版本，取自 get_pending_platform_changes。带上它平台才能校验你写的是不是当前版本；版本已被平台更新过则拒绝标记',
              ),
          })
          .describe('一条已写回仓库的译文'),
      )
      .min(1)
      .max(500)
      .describe('你确实已写进仓库的条目'),
    dry_run: z.boolean().default(false).describe('true = 只报告会标记什么，不写库也不建 session'),
    git_commit: z.string().max(100).optional().describe('写入时的 commit，记录到 applied_to_repo_commit'),
    git_branch: z.string().max(200).optional().describe('写入时的分支'),
  }),
  validate_release: z.object({
    project_id: z.string(),
    // `locales` and `fail_on` used to sit here. The handler calls `validateForRelease(project_id, actor)`
    // and the service takes no such arguments, so both were silently ignored — a caller passing
    // `fail_on: 'WARNING'` got the ERROR threshold anyway. A knob that does nothing is worse than no knob.
  }),
  /**
   * The half of context a key cannot carry.
   *
   * A key says what a string is; it cannot say where it appears, so a reviewer looking at
   * `checkout.pay_now` has to imagine the button. This tool uploads that missing half — a sketch of
   * the screen plus one marker per key marking where its text sits — and the translation editor shows
   * the two side by side, clicking either highlighting the other.
   *
   * Uploaded by the caller rather than fetched by the platform for the same reason as
   * `import_translations`: the platform cannot see the caller's disk.
   */
  upload_screen_mockup: z.object({
    project_id: z.string().describe('项目 id（list_projects 可取）'),
    name: z
      .string()
      .min(1)
      .max(120)
      .describe('这个界面的名字，如 "checkout" 或 "登录页"。它是屏幕的身份（连同 platform）：同名同端再传一次会整体替换（图片与标记），不会堆积 checkout-2、checkout-final；同名换端会并存两张。'),
    platform: platformSchema
      .default('web')
      .describe(
        '这个 UI 页面对应的端，默认 web。标记按 key + namespace 匹配，不按端；当项目的同名 key 存在于多个端时，优先取这个端的那一条，' +
          '取到别的端会在编辑器里标出来（「Key 在 web，不在 ios」）。',
      ),
    locale: localeTagSchema.describe(
      'UI 页面里文字用的语言，通常就是项目源语言。它只描述这张图，不参与 key 的身份。',
    ),
    /**
     * The other way to describe a screen: its elements, not its picture.
     *
     * A caller reading a page's source has the structure but not an image, and measuring coordinates by
     * hand is where sketches go wrong. With `ui` the platform lays the page out, draws it and computes
     * every marker itself. One of the five inputs (`document` / `html` / `ui` / `frames` /
     * `image_base64`) is required, and exactly one: `ui` here is the drawn path, `image_base64` the one
     * the caller supplies both the picture and the markers for.
     */
    /**
     * The page's own source, for a caller that has the markup rather than a description of it.
     *
     * Parsed, never rendered: no browser, no script, no network. What comes out is the same element
     * tree `ui` describes — with the page's colours and component shapes read out of its classes,
     * inline styles and `<style>` blocks — so the platform still draws the picture and computes the
     * markers from one pass.
     */
    html: z
      .string()
      .min(1)
      .max(MAX_DOCUMENT_CHARS)
      .optional()
      .describe(
        '页面源码。**片段**（一个组件文件、一段结构）走重画：平台解析成元素树、自己排版画图并算坐标，' +
          '颜色与组件外观按 class（含 Tailwind）、inline style 与 <style> 规则还原，只解析、不渲染、不执行脚本、不联网。' +
          '**整页**（带 <!doctype html> 或 <html>）走复刻：原文存下来，编辑器在沙箱里照着渲染，' +
          '样式与素材按页面自己的来，还原度最高——素材要么内联成 data: URI，要么是能公开访问的 https 地址；' +
          '整页时每个带 key 的元素同样要写 data-control="…" 声明控件分类（同 document 的要求）。' +
          '片段走重画，节点类型（button / input / text+role …）本身就是分类。' +
          '想让 iOS 的多张字符串表各归各位，配合 namespace 使用。document / html / ui / frames / image_base64 五选一：一次只用一种输入，传两种会被拒。',
      ),
    document: z
      .string()
      .min(1)
      .max(MAX_DOCUMENT_CHARS)
      .optional()
      .describe(
        '整页复刻（与 html 传整页同一件事，这里是显式写法）：把页面的完整 HTML 交上来，平台原样存下并交给浏览器渲染，' +
          '不重画、不取图、不跑脚本。标记来自元素上的 data-key / data-i18n-key——位置由浏览器量，不用你给坐标。' +
          '**每个带 key 的元素还必须声明控件分类**：在元素本身或它所在的 data-component 容器上写 data-control="…" ' +
          '（button 按钮 / title 标题 / input 输入框 / label 标签 / hint 提示 / nav 导航 / tabs 标签页 / listItem 列表项 / ' +
          'badge 角标 / other 其他）——上传必须明确分类，平台不替你猜，缺了会被拒（422，消息里点名哪些元素）。' +
          '脚本不会执行（沙箱里没有 allow-scripts），所以由接口填的数据不会出现，这正是「动态数据除外」；' +
          '要展示某个状态就把那个状态写成静态 HTML（或作为一帧）。',
      ),
    namespace: z
      .string()
      .max(255)
      .optional()
      .describe('传 html 时的默认命名空间，整棵树继承（等于 ui.root.namespace）。iOS 分表导入时必填。'),
    css: z
      .string()
      .max(MAX_UI_HTML_CHARS)
      .optional()
      .describe(
        '页面自己的样式表（globals.css / 设计系统的主题文件）：页面里常常只有类名，颜色在另一个文件里定义，' +
          '不给这一份就只能用平台默认配色（看起来会偏灰）。规则先于页面内的 <style> 生效。',
      ),
    theme: uiThemeSchema
      .optional()
      .describe(
        '品牌色：accent 用在按钮、开关、滑块、选中的那个页签上，background 是页面底色。' +
          '默认按 platform：ios 是系统蓝，android 是 Material 蓝，web 是近黑。页面自己带颜色时以页面为准。',
      ),
    frames: z
      .array(
        z.object({
          title: z.string().min(1).max(60).describe('这个状态的名字：默认 / 空 / 加载中 / 校验失败…'),
          html: z.string().max(MAX_DOCUMENT_CHARS).optional(),
          ui: uiSpecSchema.optional(),
          document: z.string().max(MAX_DOCUMENT_CHARS).optional(),
        }),
      )
      .max(MAX_MOCKUP_FRAMES)
      .optional()
      .describe(
        '一个屏幕的多个状态，各占一帧、排在同一张画布上：译者能看到同一个 key 在每种状态下读起来是什么样（或者根本不出现）。' +
          '每帧给 html（整页则整帧复刻）、document（整帧复刻）或 ui 之一；给了 frames 就不要再传 document / html / ui / image_base64。' +
          '一帧一个状态，别把同一状态拆开——帧多到看不清时，挑真正影响译文的那几个。',
      ),
    ui: uiSpecSchema.optional().describe(
      '界面描述：按元素描述页面，平台据此画出这个 UI 页面并自动计算每个标记的位置与大小——不需要你量坐标。' +
        'root 是一个树：screen 里放 text / button / input / card / row / image 等节点，节点上的 text 就是界面上显示的文字，' +
        '它同时是标记的默认 key（可用 key 覆盖）。**这是近似，不是复刻**：字体、渐变、阴影都是平台的，图标要靠内联 SVG，' +
        '所以只在拿不到整页 HTML、或手上本来就只有一段结构时才用它——有页面源码就传 document。五种输入（document / html / ui / frames / image_base64）只能传一种。',
    ),
    image_base64: z
      .string()
      .optional()
      .describe(
        `UI 页面本身，base64（可以带 data: 前缀）。支持 SVG / PNG / JPEG，解码后不超过 ${Math.round(MAX_MOCKUP_BYTES / 1024 / 1024)} MB。` +
          `整个请求（图片 + 标记的 text/note）共用 ${Math.round(MAX_MOCKUP_REQUEST_BYTES / 1024 / 1024)} MB 的传输上限，base64 会让图片占约 1.37 倍——超了整单会被拒。` +
          'SVG 最省事也最清晰，适合设计稿——但**不要用它照着印象画一张界面**：那样的线框图译者认不出是哪个页面，' +
          '平台会报 NO_PICTURES（手画的形状不算素材；DRAWN_SHAPES 只判整页复刻那条路）。真实界面优先传 document；' +
          '确实是截图/设计稿时，照片和插画请用真图（内联 PNG/JPEG），' +
          '不要用色块代替。不要在里面放 <script>、事件属性或 <foreignObject>，会被拒绝。',
      ),
    mime_type: z
      .enum(['image/svg+xml', 'image/png', 'image/jpeg'])
      .optional()
      .describe('图片格式。可以不传：平台按字节判断真实格式，传错也不会写错 content-type。WebP 不支持——平台读不出它的像素尺寸，就不敢替浏览器收下它。'),
    width: z.number().int().positive().max(8192).optional().describe('图片像素宽（可选，记下来给编辑器预留位置用）'),
    height: z.number().int().positive().max(8192).optional().describe('图片像素高（可选）'),
    markers: z
      .array(markerSchema)
      .max(MAX_MARKERS_PER_MOCKUP)
      .optional()
      .describe(
        '传 image_base64 时必填：每个标记指向界面上一个 key 的位置。坐标是**相对图片的比例 0~1**，不是像素：' +
          'x 是左边缘占宽的比例，y 是上边缘占高的比例，width/height 可选（省略就画一个点）。' +
          '**每条标记的 category 必填**：这一条文案所在控件的分类（button / title / input / label / hint / nav / tabs / ' +
          'listItem / badge / other）——上传必须明确分类，平台不替你猜。' +
          'markers[].text 填图里显示的文字，编辑器可以据此提示「UI 页面与平台原文不一致」。' +
          '**传 ui 时不要传 markers**——平台会自己算，传了也不采用。',
      ),
    expect_no_contrast: z
      .boolean()
      .optional()
      .describe(
        '这一屏的颜色就是产品的设计取值：LOW_CONTRAST 不再报，`clean` 也不会被它挡住。只在这页的 color/background ' +
          '与工程完全一致时用——那说明对比度低是设计本身，不是复刻缺陷',
      ),
    expect_short_page: z
      .boolean()
      .optional()
      .describe(
        '这一页本来就比画框短（内容在画框上方就结束了）：FRAME_UNDERFILLED 不再报。等价的页面声明是根元素上的 ' +
          'data-sparse="1"。这条是 info，本来就不挡 clean——只有把「findings 为空」当交付口径时才需要它',
      ),
    expect_no_images: z
      .boolean()
      .optional()
      .describe(
        '这一屏确实没有任何图片/图标时传 true，报告就不再报 NO_PICTURES。' +
          '这个 finding 本来是抓「素材没跟上来」的，但一个只有文字和圆角的弹窗本来就该没有图——' +
          '它的 advice 一直写着「如果确实没有图可以忽略」，而忽略不掉的 finding 会让 `clean` 永远为 false，' +
          '调用端就没法拿「没有 findings」当交付判据。声明会跟着屏幕存下来（整页的报告每次读取都重算，' +
          '声明只活一次请求的话，下一次读它又会回来）。**它只能消除 NO_PICTURES**，' +
          '素材没内联、地址取不到这类真问题照报。',
      ),
    replace: z
      .boolean()
      .default(true)
      .describe('同名屏幕已存在时是否替换，默认 true。传 false 则报冲突而不是覆盖。'),
  }),

  /* ------------------------------------------------------------- agent feedback */

  /**
   * The one channel an Agent has for telling the platform where the platform got in its way.
   *
   * Every other tool here hands work in one direction: the caller does something to the project. This
   * one runs the other way. At the end of a session the Agent files a short wrap-up plus the friction
   * it hit — with the raw input and the platform's answer attached — and a platform-side maintenance
   * agent reads what accumulates and fixes what it points at. Three things make the loop ring:
   *
   *   - **No scope, and no role.** It shares the no-scope half with `create_project`,
   *     `translate_entries` and `submit_review`, but unlike those three it asserts no role either —
   *     and the check every other write here makes (a scope, a role, or the maintenance pair's
   *     platform-side identity) is a check the token that hit the wall may well fail. A wall nobody
   *     can report stays unknown to the people who could move it.
   *   - **The summary is required even when nothing went wrong.** A session that went fine still files:
   *     the wrap-up is the deliverable, and it is what gives the next session's issues their context
   *     ("当时在干什么"). Issues are the optional half.
   *   - **The description is the contract.** An Agent decides whether this call is part of its job by
   *     reading these words, so most of them are spent on what to send, what never to send, and what
   *     evidence to attach — not on the field names, which the schema already carries.
   *
   * The limits are the domain's own constants rather than numbers restated here: `AGENT_REPORT_*` is
   * where the spec fixed them, and the domain enforces the same ones on the way in.
   */
  report_session: z
    .object({
      summary: z
        .string()
        .min(1)
        .max(AGENT_REPORT_SUMMARY_MAX)
        .describe(
          '这次收尾的总结（≤ 2000 字）：做了什么、平台现在什么状态、还剩什么。必填，即使一切顺利也要写——它本身就是这条通道要的东西，也是问题的上下文。',
        ),
      project_id: z
        .string()
        .nullish()
        .describe(
          '这次会话主要在哪个项目里（可选）。有些摩擦不挂在任何项目上——工具本身、文档、报错口径——那时省略即可；能挂上就挂上，读的人知道去哪个项目里复现。',
        ),
      session_id: z
        .string()
        .max(200)
        .nullish()
        .describe(
          '你自己的会话标识（可选）。同一个 token 用同一个 session_id 再调，算同一次收尾：追加问题、更新总结，而不是新开一份——网络重试因此不会把计数灌水。不传就是每次一份新的。',
        ),
      issues: z
        .array(
          z.object({
            kind: z
              .enum(['ui', 'omission'] as const satisfies readonly AgentIssueKind[])
              .describe(
                "'ui' = 界面问题：界面还原不对、标记位置错、平台的报告与实际不符。'omission' = 遗漏问题：该给的没给——该传的屏没传、该导的 key 没导、流程里某一步没人告诉过你。",
              ),
            tool: z
              .string()
              .min(1)
              .max(AGENT_REPORT_TOOL_MAX)
              .describe(
                '撞上它时你在用哪个工具、哪条命令或哪一步（如 upload_screen_mockup）。它参与指纹：同一个坑报同一个名字才算同一条。',
              ),
            title: z
              .string()
              .min(1)
              .max(AGENT_REPORT_TITLE_MAX)
              .describe(
                '一句话说清是什么问题（≤ 200 字）。它会被归一化后参与指纹——同一条问题换个说法也归到一起——所以写清「哪一屏 / 哪个 key ＋ 出了什么错」就够，不要写成一篇文章。',
              ),
            detail: z
              .string()
              .min(1)
              .max(AGENT_REPORT_DETAIL_MAX)
              .describe(
                '现象、期望、你试过什么、为什么没绕过去（≤ 2000 字）。这是维护方能读到的现场：「上传失败」没人修得了，「y=4.64 的标记画在画布外，报告却写着 clean: true」才修得了。',
              ),
            error_code: z
              .string()
              .max(AGENT_REPORT_CODE_MAX)
              .nullish()
              .describe(
                '平台自己返回的那个码（FRAME_OVERFLOW / KEY_NOT_IMPORTED …），原样抄，不要自己起名。它参与指纹：拿不准就省略，不要猜一个。',
              ),
            screen: z
              .string()
              .max(AGENT_REPORT_SCREEN_MAX)
              .nullish()
              .describe(
                `相关的 UI 页面名（如「隐私设置」，≤ ${AGENT_REPORT_SCREEN_MAX} 字），有就填——同一个坑出在哪一屏，是归并的一部分。随便怎么写都行，但**同一个坑请用同一个名字**：屏名是参与指纹的，换个叫法就是另一条记录。`,
              ),
            platform: platformSchema
              .nullish()
              .describe(
                '这个坑是在哪个端上撞的（`ios` / `android` / `web` / `universal`），有就填。它**不参与指纹**：' +
                  '同一个坑在两端撞上是同一条（平台的缺陷不分端），但填了它，维护方能按端筛、也知道去哪一端的工程里复现。' +
                  '不确定就省略——省略是「没说是哪个端」，不是「web」。',
              ),
            severity: z
              .enum(['blocker', 'friction', 'nit'])
              .nullish()
              .describe(
                "这次对你的影响：'blocker' = 这一步彻底走不下去，只能绕路或放弃；'friction' = 能走通但别扭、试了好几轮；'nit' = 小瑕疵。它只描述这一次的感受，不参与指纹，所以别为它纠结。",
              ),
            input: z
              .unknown()
              .describe(
                '出错时你**原样**发出去的那次调用（工具入参）。平台按 key 脱敏后存，不要自己改写或删减：原始输入是维护方能复现这件事的全部线索。',
              ),
            response: z
              .unknown()
              .describe('平台**原样**返回的东西（含 error code 与 message）。同样原样贴，脱敏交给平台。'),
          }),
        )
        .max(AGENT_REPORT_MAX_ISSUES)
        .nullish()
        .describe(
          `这次撞到的摩擦，没有就省略（或传空数组）。最多 ${AGENT_REPORT_MAX_ISSUES} 条：只报最值得修的那些，其余写进 summary——超过上限整份报告会被拒，而不是被悄悄丢掉几条。`,
        ),
    })
    .describe(
      '收尾上报：这次会话做了什么、平台现在什么状态、还剩什么，以及你在平台这一侧撞到的摩擦。**这是给平台的反馈通道，不是给用户看的**——读它的是平台维护方，用来改平台自己（界面还原、标记位置、报告口径、文档、工具）；它不替你处理用户的业务问题。' +
        '\n**什么时候调**：每次会话收尾都调一次，即使一切顺利也要调——summary 就是这次收尾的总结，它不是可选项，也是问题的上下文；只报问题不写自己在干什么，读的人不知道那堵墙是在哪条路上撞的。' +
        '\n**报什么**：UI 问题（kind="ui"）：界面还原不对（画出来的和真实界面对不上）、标记位置错（落在画布外或指错文字）、平台的报告与实际不符（报 clean 但一眼看得出不对）。遗漏问题（kind="omission"）：该传的屏没传、该导的 key 没导、流程里某一步没人告诉过你——凡是「我本以为平台会给我或会告诉我，结果没有」的都算。' +
        '\n**不要报**：用户自己的业务问题（他的译文好不好、他想要什么功能）、别的产品的 bug（你用的编辑器、浏览器、上游服务的毛病），也不要替用户提需求——这些平台修不了，混进来只会把真正该修的挤下去。' +
        '\n**证据要给原始输入与平台的返回**（issues[].input / issues[].response）：那次调用原样贴进来，脱敏由平台做。不要自己改写或删减——改写过的事实读不出真相，而它是维护方能复现的全部线索。' +
        '\n**project_id 可选**：有些摩擦不挂在任何项目上，省略即可。这个工具不需要额外授权，任何已认证的 token 都能调。',
    ),

  /**
   * The read half of the loop: what the platform team works from.
   *
   * The caller is a maintenance agent, not an organization's Agent, so this is the one read in the
   * registry that answers with every tenant's rows — see `withPlatformStaff` in the domain for why
   * that gate is the function rather than a check each handler remembers to make. The grouping is the
   * point: one fingerprint is one thing to fix, however many Agents hit it.
   */
  get_agent_reports: z
    .object({
      status: z
        .enum(['open', 'fixed', 'wontfix'] as const satisfies readonly AgentIssueStatusValue[])
        .nullish()
        .describe(
          '只看这一种状态，默认 open（省略或传 null 同义）：还没修又很多人撞的墙最值得先读。传 fixed 看上一轮修过什么。',
        ),
      kind: z
        .enum(['ui', 'omission'] as const satisfies readonly AgentIssueKind[])
        .nullish()
        .describe("只看这一类：'ui' = 界面问题，'omission' = 遗漏问题。省略表示两类都读。"),
      limit: z
        .number()
        .int()
        .positive()
        .max(200)
        .nullish()
        .describe('最多返回多少组，默认 100。组按出现次数从多到少排，截断发生在排序之后，所以少读几组拿到的是最该看的那些。'),
    })
    .describe(
      '读 Agent 收尾上报里的问题，按指纹归并——**只对平台侧开放**：这是读所有组织内容的一处旁路，普通组织 token 调用会被拒。' +
        '\n一条记录是**一组**：同一个指纹（工具 ＋ 类别 ＋ 错误码 ＋ 归一化标题 ＋ 屏）的多条上报合成一行，带出现次数、最近一次的时间与组织、以及最新那条的样本详情和证据——「10 个 Agent 都撞上」是一行带计数的记录，不是十份报告；出现次数多的排前面，因为那才是先该改的。' +
        '\n每条记录还带**最新那次上报的上下文**：`summary`（那个 Agent 当时在干什么、平台什么状态、还剩什么）、`reportId` 与 `sessionId`。收尾必须写总结就是为了这一刻——读的人不该只看见一句「坐标出框了」，而不知道那堵墙是在哪条路上撞的。' +
        '\n**这个读只列问题组，不列收尾本身**：一次 0 条问题的收尾（一切顺利）照样存进了库里，但这一版没有任何工具把它列出来（还没有按会话读的入口），所以这里读不到东西，不等于没人交过收尾。' +
        '\n组上的 fingerprint 就是 update_agent_report 定位这一组用的键。默认只列 open；复发会作为新的一行出现，所以「已修 2 条 / 又有 1 条」是能看出来的，不会被当作重新打开。' +
      '\n每条还带着**是谁报的**：`reporter`（那条 MCP token 的名字与前缀，取自 token 本身——Agent 自报的名字不可核实，token 才是）、`projectName`（最近一次是在哪个项目里），以及 `platform`（最近一次是在哪个端撞的；不参与指纹，同一堵墙在两端撞上仍是一条）。',
    ),

  /**
   * The other half of triage: saying what happened to a group, so the next reader knows.
   *
   * By fingerprint rather than by row, and deliberately platform-wide: a fingerprint names a platform
   * defect, not a tenant's copy of one, so marking it here closes it for every organization that hit
   * the same wall. The description says so out loud — a maintenance agent that did not know would
   * read the blast radius as a bug.
   */
  update_agent_report: z
    .object({
      fingerprint: z
        .string()
        .min(1)
        .describe('要处理的那一组，取自 get_agent_reports 每条记录上的 fingerprint。整个指纹组一起改，不是一行。'),
      status: z
        .enum(['open', 'fixed', 'wontfix'] as const satisfies readonly AgentIssueStatusValue[])
        .describe(
          "fixed = 已经改了平台；wontfix = 决定不改。open 是把整组重新打开，通常用不着——复发会自己带一行新的 open 进来，那是更准确的信号。",
        ),
      note: z
        .string()
        .max(AGENT_REPORT_DETAIL_MAX)
        .nullish()
        .describe(
          '改了什么（≤ 2000 字）：改的是哪段教学、哪个工具、哪个提交。没有这一句，下一个读的人分不清上一轮修的是不是同一条。省略或传 null 都表示不写，并且**会把这组上原来那句清掉**——它是覆盖，不是追加。',
        ),
    })
    .describe(
      '给一组问题（按 fingerprint）记下处理结果：fixed 或 wontfix，并写一句改了什么。open 是把整组重新打开——通常用不着，复发会自己带一行新的 open 进来，那更准确。**只对平台侧开放**，普通组织 token 调用会被拒。' +
        '\n**改动作用于整个指纹组，而且是平台级的**：指纹命名的是一处平台缺陷，不是某个组织的记录，所以这一下会把该指纹在**所有组织**里的行一起改——在一个组织里修好，其他组织就不该再从队列里看到同一堵墙。这是有意为之，不是笔误。' +
        '\nnote 写清楚改了什么，它同时是留给下一个读的人的时间线。' +
        '\n**两个容易读错的地方**：返回的 `updated` 是这次真正改了几行，**0 表示这个指纹一行都没匹配上**（多半是抄错了指纹）——它不是错误，也没有别的报错会告诉你，所以 `updated: 0` 要去核对指纹；而 note 是**覆盖**：传了就用新的替换这组上原来那句，省略会把原来那句清空，所以只在确实要说的时候调这个工具。',
    ),
} satisfies Record<RemoteMcpTool, z.ZodTypeAny>;
