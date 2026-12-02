export const REMOTE_TOOL_DESCRIPTIONS: Record<string, string> = {
  create_project: '创建一个项目，并返回可直接写入 .localehub/config.yaml 的配置（初始化用）',
  import_translations: '把一批语言文件内容写入项目（初始化用；默认 dry-run，需 confirm=true 才落库）',
  list_projects: '列出当前 token 可访问的项目',
  get_project: '读取项目详情',
  list_project_locales: '读取项目语言列表',
  search_translation_keys: '检索翻译 Key（按 key 名、原文或译文匹配）',
  get_translation_entry: '读取单条翻译条目',
  get_glossary: '读取术语库（解析后：项目覆盖组织级、被关掉的不出现）',
  upsert_glossary_terms: '提出术语（只能落成草稿，定稿由人决定）',
  extract_glossary_candidates: '从已有译文里数出候选术语与它已有的译法',
  import_glossary_terms: '导入整份词表（按 term 覆盖；默认草稿，可指定直接定稿）',
  search_translation_memory: '检索翻译记忆',
  translate_entries: '调用 AI 生成草稿译文（永不自动通过审核）',
  review_translation_entries: '提交审核决定（需要审核权限）',
  get_qa_issues: '读取 QA 问题',
  update_translation_draft: '更新译文草稿',
  submit_review: '提交审核',
  get_project_sync_status: '读取仓库同步状态',
  get_pending_platform_changes: '读取待拉取的平台变更',
  validate_release: '发布前校验',
  // The preferred input is the page itself, and saying otherwise here would contradict the tool's own
  // description and the guide. This line read 「传 ui 元素树，平台自己画图并算坐标」 for two rounds after
  // the replica path replaced it — nothing kept the two texts in step, so this one never moved.
  upload_screen_mockup: '把UI 页面与每个 key 的位置传给平台（首选整页 document，平台不重画、交给浏览器渲染）',
  list_screen_mockups: '列出已经上传的UI 页面：每屏的端、语言、类型、标记数、未对上数、上传时的 finding 代码',
  get_screen_mockup:
    '按名称或 id 读回一屏：当前规则下重算的报告，以及每条标记对上的 key、原文与译文；要逐字节核对平台存的那份就传 include_document',
  get_screen_coverage: '还差哪些 key 没有出现在任何UI 页面上——「没有遗漏文案」的那一半对账',
  mark_applied: '回报已审核译文已写进仓库，平台据此停止再次下发（需 translation.apply）',
  // The feedback loop. `report_session` is the one write with no scope — any authenticated token may
  // file a closing report — and the other two are platform-side reads and triage rather than tenant
  // operations, which is why neither names a project.
  report_session: '收尾上报：这次会话做了什么、平台现在什么状态，以及你撞到的 UI 问题与遗漏（任何 token 可调，不需要额外授权）',
  get_agent_reports: '按指纹归并地读 Agent 上报的问题（仅平台侧；默认只列 open，出现次数多的在前；每条带最新那次收尾的 summary）',
  update_agent_report: '把一组指纹标成 fixed/wontfix 并记下改了什么（仅平台侧；整组一起改，且跨组织生效）',
};
