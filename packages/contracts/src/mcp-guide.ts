/**
 * What the Remote MCP tells a client about itself.
 *
 * The server's `instructions` is the one piece of text a client is expected to put in front of the
 * model before any tool call, so it is where "how do I use this" has to be answered. It used to be
 * two sentences describing what the server *cannot* do, and an agent connecting to it had to learn
 * the tool shapes by sending deliberately malformed calls and reading the validation errors — three
 * round trips to discover `files[0].entries[0].key`, and it never discovered the fields that have
 * defaults, which are exactly the ones that decide whether the import lands correctly.
 *
 * The guide below is deliberately specific. Vague guidance ("provide the localization files") is
 * what produced the probing; the rules that follow are the ones a caller cannot infer from the
 * schema and cannot recover from afterwards.
 */

/**
 * Server instructions: kept short because every client shows it, and every word costs context.
 * The detail lives in `localehub://import-guide`, which a client fetches only when it needs it.
 */
export const REMOTE_MCP_INSTRUCTIONS = [
  'LocaleHub：本地化平台。这里只有平台侧数据与业务工具（项目、Key、译文、术语、翻译记忆、QA、审核、同步），',
  '它无法访问开发者的本地文件系统——读写仓库文件由 CLI（localehub）或你自己的文件工具完成。',
  '',
  '两个方向，别搞反：',
  '· 仓库 → 平台：import_translations（首次导入）、CLI 的 sync push（日常）。',
  '· 平台 → 仓库：get_pending_platform_changes 读出已审核译文 → 你写进文件 → mark_applied 回报。',
  '',
  '上传（import_translations）前必读 localehub://import-guide。三条最容易出错的规则：',
  '· locale 按仓库实际目录填（zh-Hans.lproj 就传 zh-Hans）：等价的标签会归入项目已有的语言（zh-Hans → zh-CN，或 en → 项目里**唯一**的 en-*；有两个 en-US/en-GB 时会被判歧义而拒绝），',
  '  项目没有的语言：**Agent 不会自动新增**——会以 POLICY_VIOLATION 拒绝，请项目管理员先在项目设置里添加；人通过 UI/CLI 导入时仍会自动新增，并在返回值与审计里报告。只有「项目同时有 zh-CN 和 zh-TW，来的却是 zh」这种无法判断的情况才会被拒；',
  '· platform 默认是 web，iOS 必须显式传 ios，且要与仓库配置里的 platform 一致；项目没有这个端也会自动加上；',
  '· 一次调用放多少由**体积**决定，不由条数：批量写入有 60 秒预算（实测一个 10,400 条的项目按每批 800 全部通过），',
  '  真正的限制是请求体（仓库扫描上传 8 MB，MCP 传输 4 MB）。超时会整批回滚、不会写半份，减小批次重跑即可。',
  '',
  '顺手（可选，但很值）：upload_screen_mockup 把译文放回界面里——编辑器的「UI 页面」并排显示图与译文，点标记跳到译文。',
  '不管源码是什么技术栈（iOS / Android / Web / Flutter / RN），都先把它转成 HTML 传进来。两条路：',
  '**整页**（document，首选）平台不重画——它把那份 HTML 原样交给浏览器渲染，所以界面长什么样，图上就是什么样；',
  '**片段/描述**（html/ui）平台才解析元素树、自己排版画图。两条路都不用你画图、不用你量坐标；标签栏、开关、滑块、卡片都有对应写法，见教程。',
  '整页这条路上画框默认由 platform 决定（ios 390×844、android 412×915、web 1280×800）；页面自己声明的画布只要是',
  '平台认识的屏幕尺寸之一（±24px，390×844 / 412×915 / 1280×800）就按它渲染——手机宽度的 Web 页面就写 `body{width:390px;height:844px}`。',
  '坐标越出**生效的画框**会被拒（FRAME_OVERFLOW），声明的画布平台不认识（多半是单位搞混）也拒（CANVAS_MISMATCH）。',
  '最常见的成因是单位：安卓的数值是 dp，同一屏的截图是 2× 或 2.625×，把截图像素当 dp 抄就会整屏放大。',
  '节点的 text 默认就是 key（可用 key 覆盖）；指向还没导入的 key 不算错，会在 markers.unmatched 里报告，导入后自动对上。',
  '有 shell 权限、且页面是 JSX/TSX/HTML 时更省事：localehub mockup --page <页面文件> --confirm 读同一个页面的源码并直接上传。',
  '原生应用**能跑起来**时还有比写 HTML 更准的一条路：localehub mockup capture（adb 取 screencap + uiautomator dump，' +
  '图就是应用本身、框是量出来的真实位置；要接设备、要 shell 权限）。' +
  '注意没有 dry run：同名屏幕再传一次是整体替换（旧图与旧标记不再保留），别拿它「先试一下」。细节见 localehub://screen-sketch-guide。',
  '',
  '术语（可选，但那是「同一个词只有一种译法」的唯一办法）：get_glossary 读，extract_glossary_candidates 看项目已有的说法，upsert_glossary_terms 提，import_glossary_terms 导整份词表（默认草稿）。',
  '提上去的一律是草稿——定稿由人在后台做，也只有定稿的术语会让 validate_release 不通过。',
  'upsert_glossary_terms 改不动已定稿的词条（会在 untouched 里告诉你）；import_glossary_terms 是整表导入，',
  '它默认也只写草稿，但你显式传 status=APPROVED（要 PROJECT_MANAGER）时会连已定稿的行一起改写——那是「我确认这份表就是对的」的意思，别随手用。',
  '你在仓库里反复看到同一种固定说法（产品名、导航词、按钮文案）时，那正是该提的；译法不确定就只传 term，不要猜。',
  '',
  '先看不写有三个入口：import_translations 用 confirm=true 才落库，mark_applied 用 dry_run=true 只看结果，',
  'translate_entries 用 write_drafts=false 只返回候选不写库：传 entry_ids（已有的条目）或 keys（还没有条目的字符串），',
  '  再加上 style（concise 简短 / playful 幽默 / formal 正式 / custom:<说明>），一次回来至少 3 条候选；',
  '  挑好之后用 chosen="<那一条>" + write_drafts=true 写进草稿（不会再调模型），或者照常用 update_translation_draft。',
  '  还可以按控件分类限制：categories=["button"]（或 title / input / label / hint / nav / tabs / listItem / badge / other）——',
  '  只翻译出现在这些控件上的 Key（分类看 get_screen_mockup 的 categories 与 markers[].category）；同一 Key 挂在多类控件下任一命中即算，没有 UI 页面的 Key 在过滤打开时不翻。',
  '  项目设置里给各控件分类配置的固定 AI 翻译条件会自动带进提示词，每条结果在 results[].conditions 里回显；那是项目配置，只能在网页「AI 翻译配置」里改，agent 没有工具改它。',
  '其余写工具（review_translation_entries、update_translation_draft、submit_review、create_project、upload_screen_mockup、',
  'glossary 的 upsert_glossary_terms 与 import_glossary_terms）一调即写，没有预演。',
  '**注意 scope**：默认签发的 token 只有 project.read / repository.scan / sync.preview / sync.push / translation.read / translation.pull / glossary.read / qa.execute——',
  '所以这几个工具一调就是 403（除非签发时勾上了对应 scope）：review_translation_entries 要 translation.review、',
  'update_translation_draft 要 translation.write、mark_applied 要 translation.apply、两个 glossary 写工具要 glossary.write。',
  '其中 **translation.review 建议一直不给**：AI 生成的译文一律是草稿，审核与发布要由人完成——要人批就到编辑器里批。',
  '',
  '**收尾上报（每次会话结束都做一次）**：结束前调一次 report_session，写清三件事——这次做了什么、平台现在什么状态、还剩什么。',
  '总结是必填的，**即使一切顺利也要写**：它本身就是这条通道要的东西，也是问题的上下文（下一条会话要知道你当时在干什么）。',
  '顺带撞到的摩擦一并报上，只报两类：',
  '· **UI 问题**（kind="ui"）——界面还原不对、标记位置错（落在画布外或指错文字）、平台的报告与实际不符（报 clean 但一眼看得出不对）；',
  '· **遗漏**（kind="omission"）——该传的屏没传、该导的 key 没导、流程里某一步没人告诉过你。',
  '报问题要给**原始输入与平台的返回**（issues[].input / issues[].response）：那次调用与那条报错原样贴进来，脱敏由平台做——改写过的事实读不出真相。',
  '它**不需要额外授权**：不要求 scope，也不要求角色——手里只有默认 token、权限最低的那个 Agent 也能把墙报回来，正是为了不把撞墙的人挡在门外。',
  '**不要报**用户的业务问题（他的译文好不好、他想要什么功能）——平台修不了，混进来只会把真正该修的挤下去。',
].join('\n');

/**
 * The upload guide, served as `localehub://import-guide`.
 *
 * Markdown rather than JSON because its reader is a model, and every rule here is one that a
 * caller either cannot discover from the schema (defaults are invisible) or cannot undo (a locale
 * code, a platform, a namespace are all part of a key's identity).
 */
export const REMOTE_MCP_IMPORT_GUIDE = `# 把本地语言文件上传到平台

## 0. 先读，别试错

工具的完整入参 schema 会随 \`tools/list\` 一起下发，包含类型、必填项与默认值。不要用「发一个畸形请求看报错」的方式
摸形状——报错只会告诉你**必填**字段，凡是带默认值的字段全部隐身，而这里带默认值的字段恰好是最危险的三个
（\`platform\`、\`namespace\`、\`confirm\`）。

## 1. 调用形状

\`\`\`jsonc
{
  "project_id": "<uuid>",
  "confirm": false,                       // 默认 false = 只报告不写入
  "files": [
    {
      "path": "locales/ja-JP/Localizable.strings",  // 仓库里的相对路径，仅作标识
      "locale": "ja-JP",                            // 填仓库里实际的目录名；等价标签（zh-Hans → zh-CN）平台自己对齐，见 §2
      "platform": "ios",                            // 默认 web —— iOS 必须显式传 ios
      "namespace": "Localizable",                   // 可选；多张字符串表必须靠它区分
      "entries": [{ "key": "checkout.title", "value": "お会計" }]
    }
  ]
}
\`\`\`

## 2. 三条事后难改的规则

**locale 填仓库里的实际目录名，平台会自己对齐。** 项目是权威项目已有的语言，仓库是权威它自己有哪些语言：

| 情况 | 平台怎么做 |
| --- | --- |
| 完全相同（项目有 \`zh-CN\`，你来 \`zh-CN\`） | 直接用 |
| 等价标签（项目有 \`zh-CN\`，你来 \`zh-Hans\`；项目有 \`en-US\`，你来 \`en\`） | 归入已有的那个，并在返回值 \`expansion.localesMatched\` 里报告 |
| 项目没有（项目只有 \`en-US\`，你来 \`fr-FR\`） | **Agent 不会新增**：以 \`POLICY_VIOLATION\` 拒绝，请项目管理员先在「项目设置」里添加（人的 UI/CLI 导入仍会自动新增，带可读名字 \`法语（法国）\`，报告在 \`expansion.localesAdded\`） |
| 无法判断（项目同时有 \`zh-CN\` 和 \`zh-TW\`，你来 \`zh\`） | **拒绝**并列出候选，要求传确切代码——猜错会把文本归到错误的语言下，且很难回头 |

等价判断只在脚本与地区真正互替时成立（\`zh-Hans\` ↔ \`zh-CN\`、\`zh-Hant\` ↔ \`zh-TW\`），或标签是光秃秃的语言
（\`ja\` 对上唯一的 \`ja-JP\`）。它**不会**把 \`zh-Hant\` 认成 \`zh-CN\`。

为什么这件事重要：源文是靠 \`locale === sourceLocale\` 认出来的。以前 \`zh-Hans\` 不被认成 \`zh-CN\`，于是
**一条 source version 都不生成**，译文全部 \`basedOnSourceVersionId = null\`——项目变成「有译文、没有原文」，
占位符校验、源文变更标 stale、AI 翻译都没有参照物。

**platform 决定 key 的身份。** key 的身份是 \`(项目, platform, namespace, key)\`。要与
\`.localehub/config.yaml\` 里文件映射的 \`platform\` 一致：导入成 \`web\`、之后用 \`ios\` 扫同一批文件，平台会认为是
两套不相干的 key，表现为「一批新 key + 一批待归档」，不报错。iOS 用 \`ios\`，Android 用 \`android\`，
多端共用一份文案用 \`universal\`。项目没有这个端时，Agent 会收到 \`POLICY_VIOLATION\`（请管理员添加或用 \`create_project\` 声明）；人的导入仍会自动加上，并在 \`expansion.platformsAdded\` 里报告。
每条 key 的 platform 取它所属文件的 \`files[].platform\`——所以一个文件放什么端，是整批 key 的身份。
（条目级的 \`platform\` 只有 REST 的 \`/sync/scans\` 收；MCP 这个工具的条目 schema 里没有它，写了会被丢掉。）

**多张字符串表要用 namespace 分开。** key 的身份里**没有文件路径**。iOS 的 \`Localizable\` / \`InfoPlist\` /
\`LaunchScreen\` 是三张独立的表，都用默认空 namespace 导入就是拍平成一个 key 空间，同名 key 互相覆盖（后写的赢，
不报错）。用 \`namespace\` 承载表名。

## 3. 分批，以及为什么分批是安全的

整个导入（scan → preview → push）是**三步各自的事务**，各自有 **60 秒**预算（\`BULK_TRANSACTION_TIMEOUT_MS\` 可配），
不是普通接口的 5 秒——三步都走 \`withOrganizationBulk\`，因为写入量由调用方决定。超时会**整批回滚，不会写半份**，
所以失败是干净的：减小批次重跑即可。注意回滚只覆盖超时那一步——先提交的扫描行与计划会留下（计划一小时后过期），
它们本来也只会被同一批内容幂等地重跑一遍。

一次调用的开销**主要与这一批的条数有关**；预览那一步仍要把项目现有的译文读一遍做计划（这是为了保证
"没在这一批里的 key 不会被判成删除"），所以项目越大，那一步越慢——但它不写任何东西。所以：

- 按「文件 × 语言」分批，按**体积**决定每批多大：几千条一批完全没问题（实测一个 10,400 条的项目按每批 800 全部通过），
  真正的上限是请求体（仓库扫描上传 8 MB、MCP 传输 4 MB），不是事务预算。
- 分批**不会**把没在这一批里的 key 判成删除：导入是**部分上传**，它只说「这几个文件是这样」，
  不对其余文件表态。这一点由平台保证，不需要你做什么。
- 对未改动的值重复导入是幂等的（不产生重复版本），返回值里的 \`unchanged\` 就是这些条数。可以放心重跑。
- MCP 请求体上限 4 MB，是另一个分批的理由。

如果某次仍然超时，那是这一批太大或数据库正忙——减小批次重跑，不要试图一次发完；可也不必一次只发几百条，
把一个项目拆成几十次调用：写入开销只与本批条数有关，把批次压小反而让每一次都要重读一遍项目。

## 4. 推荐顺序

1. \`get_project\` + \`list_project_locales\` —— 拿到 sourceLocale 与已有语言代码，**不要猜**。
2. 若 platform 不对（例如项目建成了 \`web\` 但内容是 iOS），先处理它：MCP 里没有改 \`sourceLocale\` 的工具
   （\`import_translations\` 也不行）；项目还一条译文都没有时，编辑器设置页或 \`PATCH /projects/:id\` 可以改，
   有了译文就只能重建；\`platform\` 也不能由 Agent 在导入时新增（项目没有这个端会以
   \`POLICY_VIOLATION\` 拒绝，见 §2），必须先用 \`create_project\` 的 \`platforms\` 声明好，或请管理员添加。
   项目还是空的时候重建最便宜。
3. 每个文件先 \`confirm: false\` 跑一次 dry run：核对 \`files[].isSource\`（源文判定按**归入之后**的代码算）、
   \`entryCount\`，以及 \`expansion\`——它会告诉你这次导入会新增哪些语言、把哪些标签归入已有语言、新增哪个端。
   dry run 只回答不写。
   确认导入后的返回值里还有 \`unchanged\`：本次内容与平台已有译文完全一致的条数。它不写库，所以**重跑同一个
   文件是安全的**——看这个数就知道上次是不是已经生效了。
4. 分批 \`confirm: true\` 导入，从源语言文件开始。
5. 全部导入后 \`get_project\` 看 counts，再用 \`get_qa_issues\` 跑一遍。
6. 先问项目自己：\`extract_glossary_candidates\` 从已有译文里数出反复出现的说法与它已有的译法（带条数、例子）。
   一个和 152 条既有译文相矛盾的提议比不提更糟，所以这一步先做，再决定提什么。提成草稿用 \`upsert_glossary_terms\`：提上去的是候选，不改变任何已有译文，
   由人定稿后 validate_release 才会因它不通过。**译法不确定就只传 \`term\`**——平台会把「有这个原始词、没有译法」当作待补，而不是当作答案。
7. 平台 → 仓库方向：\`get_pending_platform_changes\` → 写文件 → \`mark_applied\`（需要 \`translation.apply\` scope）。

## 5. 为什么可以放心分批

MCP 的导入每次都是一次**部分上传**：它只说「这几个文件是这样」，不会说「其余文件没了」。所以按批导入不会把
没在这一批里的 key 判成删除——这一点由平台保证，不需要调用方做什么。

一次调用的开销只和**这一批的条数**有关，和项目已经有多大无关。（早先不是这样：计划里会为项目已有的每一条
都生成一个条目，于是往一个有几千条的项目里导入 1 个 key 也会超时。已修。）

## 6. UI 页面（可选，但很值）

译文缺的从来不是词，是**位置**：\`checkout.pay_now\` 到了译者手上没有按钮。\`upload_screen_mockup\` 把界面和译文
并排显示在编辑器的「UI 页面」里，点标记跳到译文、选译文点亮标记。

上游该走的路是**整页复刻**：把那一屏真实的 HTML 交上来（\`document\`，或 \`html\` 里直接放整页——带
\`<!doctype html>\` 或 \`<html>\` 就算整页），平台不重画，编辑器在沙箱里照着渲染，看起来就是那个页面。
只有一段代码、没有整页时才退到片段重画（\`html\` 片段或 \`ui\` 元素树），那是近似，不是复刻。

**还原度取决于一件事：那份 HTML 是不是真实界面的 HTML。** 拿不到页面源码时最容易出的错，是照着眼睛
写一份示意图——灰条当文字、手画的形状当图标——那传上来就是线框图，译者认不出是哪个页面（平台会报
\`DRAWN_SHAPES\`）。原生界面（iOS/安卓/Flutter/RN）的布局数值和图片都在工程里，按下面的对照表读出来照抄，
图从资源目录取原件内联成 \`data:\` URI——逐栈对照表在 \`localehub://screen-sketch-guide\` 的 §9。

完整教程见 \`localehub://screen-sketch-guide\`：§0 两条路的取舍、§7 报告怎么读、**§9 逐栈对照表
（布局数值在哪、图在哪、颜色在哪）**、key 与 namespace 从哪来、上限、两件不可逆的事，
以及「让 CLI 从页面源码直接生成」（\`localehub mockup --page <页面文件> --confirm\`）。

## 7. 解析本地文件

\`.strings\` 的坑：UTF-16 + BOM、\`/* 注释 */\`、\`\\"\` \`\\n\` \`\\\\\` \`\\uXXXX\` 转义、重复 key、值里出现 \`=\`。
解析错一位，平台存下的 \`contentHash\` 就是错的，之后每次同步都会冒出假 diff。
平台的解析器（\`packages/format-adapters/src/adapters/ios-strings.ts\` 的 \`parseAppleStrings\`）可以作为行为参照。
`;

/**
 * The screen-sketch guide, served as `localehub://screen-sketch-guide`.
 *
 * Split out of the import guide rather than appended to it: the two flows share nothing but the
 * project id, and an agent asked to "show the translators where this text lives" should not have to
 * read a `.strings` parsing tutorial to learn that it does not have to draw anything.
 */
export const REMOTE_MCP_SKETCH_GUIDE = `# 把UI 页面传上来：让每句译文有地方站

## 0. 一句话：整页传 \`document\`（复刻），片段传 \`html\`（重画）

**还原度最高的是整页复刻**：把页面的完整 HTML 交上来（\`document\`，或 \`html\` 里直接放整页——
带 \`<!doctype html>\` 或 \`<html>\` 就算整页）。平台不重画，原文存下来，编辑器在沙箱里照着渲染：
配色、圆角、字体、图片、背景全是页面自己的，看起来就是那个页面。素材要跟着上来：本地文件内联成
\`data:\` URI，或者用能公开访问的 \`https\` 地址。脚本会存下来但**不会执行**（沙箱里没有 allow-scripts），
所以由接口填的数据不出现——**动态数据除外**，要展示某个状态就把那个状态写成静态 HTML 或作为一帧。

**片段**（一个组件文件、一段结构）走重画：平台解析出元素树、自己排版画图并算出坐标，颜色与组件外观按
class（含 Tailwind）/ inline style / \`<style>\` 规则还原。用在没有整页、只有一段代码的时候。

**整页复刻的前提是那份 HTML 就是真实界面的 HTML**，不是照着眼睛写的一份示意图。这是这条路上唯一真正的坑：
拿不到源码时，容易退化成「画一张像它的图」——灰条当文字、手画的形状当图标——传上来就是一张线框图，
译者认不出是哪个页面，平台也会报 \`DRAWN_SHAPES\`。**原生界面也一样**：布局数值和图片都在工程里
（Auto Layout 约束、\`layout_*\`、Flutter 的 padding、资源目录里的图），按 §9 的逐栈对照表读出来照抄。

**画框默认由 \`platform\` 决定，但页面可以声明自己的画布**：android 412×915、ios 390×844、web 1280×800 是默认值；
在 \`html\`/\`body\` 或 screen/frame/canvas/page/artboard 这类选择器上写 \`width\`/\`height\`（px）就是声明，平台按声明渲染，
**前提是它等于平台认识的某个屏幕尺寸**（±24px：390×844 / 412×915 / 1280×800）——手机宽度的 Web 页面正是这么写的
（\`platform: "web\` 加上 \`body{width:390px;height:844px}\`，不用为了拿到手机画框去冒充 ios）。整页这条路按绝对定位的
\`left/top/width/height\` 核对，**坐标越出生效的画框就拒绝上传**（\`FRAME_OVERFLOW\`；声明的画布平台不认识是 \`CANVAS_MISMATCH\`），
因为框外的内容在编辑器和图里都不存在。数值从截图量的要先除以密度——安卓是 dp，412dp 的屏截图宽 824（2×）或 1080（2.625×），
按 1× 抄会整屏放大一倍（§10 ⑦）。

不想给源码时：\`ui\` 是自己写元素树（同样的排版与出图），\`image_base64\` + \`markers\` 是自己画图、
自己量坐标，留给设计稿和截图。

**片段与 \`ui\` 怎么选**（两者都走重画，区别只在输入）：手上有 HTML（或能生成 HTML）就用 \`html\` 片段——类名、inline style、
\`<style>\` 里的颜色由平台读出来，比你手抄一遍准；**只有元素结构、没有源码**时才写 \`ui\` 树。

两条路都不需要量坐标：整页由浏览器量（编辑器渲染时实测每个元素），片段与 \`ui\` 由平台排版时算——
**不需要量坐标**是这两条路共同的承诺。理由很直接：页面改一行文案，手量的坐标就全废了；从页面里读出来的东西，改一行只需要重新生成一次。

## 1. 调用形状（html）

\`\`\`jsonc
{
  "project_id": "<uuid>",
  "name": "练习页",              // 屏幕的身份：同名再传 = 整体替换
  "platform": "ios",            // 这个 UI 页面的端，默认 web
  "locale": "zh-CN",            // 图里文字的语言，通常就是 sourceLocale
  "namespace": "Localizable",   // 可选；分表的项目必填，整棵树继承
  "html": "<div class='card'><h1>练习</h1><button data-key='exam.next' data-control='button'>下一步</button></div>"
}
\`\`\`

上面这个例子是**片段**，走重画。整页走复刻，形状一样，只是把整页 HTML 放进 \`document\`（或放进 \`html\`）：

\`\`\`jsonc
{
  "project_id": "<uuid>",
  "name": "保单列表",
  "platform": "web",
  "locale": "zh-CN",
  "document": "<!doctype html><html><head><style>body{background:#f6f7f9}</style></head><body>\\n    <div class=\\"policy-card\\" data-component=\\"policy-card\\">\\n      <h1 data-key=\\"policy.title\\" data-control=\\"title\\">我的保单</h1>\\n      <img src=\\"data:image/svg+xml;base64,PHN2Zy8+\\" alt=\\"\\" />\\n      <button data-key=\\"policy.view\\" data-control=\\"button\\">查看详情</button>\\n    </div>\\n  </body></html>"
}
\`\`\`

片段这条路**只解析，不渲染、不执行脚本、不联网取资源**：\`<script>\` 与注释里的内容不会被当成文案；样式只认颜色、圆角、字号、
间距、阴影、对齐这些渲染器画得出来的属性，\`hsl()\`、\`@media\`、伪类一律忽略。整页这条路则相反：页面自己的
\`<style>\`、\`@media\`、web font 全部按浏览器的方式生效，平台只是把它原样交回给浏览器。

**HTML 里的文案怎么对上 key**：给元素加 \`data-key="checkout.pay"\`（或 i18next 的 \`data-i18n-key\`）——HTML 没有
\`t('…')\` 这样的调用。片段 / \`ui\` 这条路不写 key 时以文案本身为 key（只有按源文命名的项目才对得上）；
整页复刻必须挂 \`data-key\`——一处都没有会被直接拒绝（\`NO_KEYS\` / 422），因为平台重画不出文字的位置。

**每个带 key 的元素还必须明确控件分类：\`data-control="…"\`**（写在元素本身，或写在它所在的 \`data-component\`
容器上让整个组件一起分类——「组件分类」）。十个取值：\`button\` 按钮 / \`title\` 标题 / \`input\` 输入框 / \`label\` 标签 /
\`hint\` 提示 / \`nav\` 导航 / \`tabs\` 标签页 / \`listItem\` 列表项 / \`badge\` 角标 / \`other\` 其他。上传时平台**不再替你猜**：
有任何一个带 key 的元素没分类，上传会被拒（422，消息里点名是哪些元素、有哪些取值）。手画图
（\`image_base64\` + \`markers\`）则在每条标记上写 \`category\`（必填，同一个枚举）。\`ui\` 描述的节点类型本身就是分类
（\`button\` / \`input\` / \`badge\` / \`tabs\` / \`nav\` / \`text\` + \`role\`），不用另写。

### 不管源码是什么技术栈，都先转成 HTML

这是这套流程里唯一的「统一入口」：一套写法、一份教程、一个渲染器。片段 / \`ui\` 这条路存下来的是平台自己按元素树
画出的 SVG 与标记坐标（改画法、加主题不用你重新上传）；整页复刻则相反，存的是你的那份 HTML，交给浏览器原样渲染。

| 你的代码 | 写成 | 平台画成 |
| --- | --- | --- |
| iOS \`NavigationStack\` + \`.navigationTitle("设置")\` | \`<nav><h1>设置</h1></nav>\` | 顶栏（横跨整屏） |
| Android \`TopAppBar\` | 同上 | 同上 |
| iOS \`TabView\` / \`UITabBar\` | \`<div class="tabbar"><a>首页</a><a>保单</a><a>我的</a></div>\` | **贴屏幕底部的**标签栏 |
| Android \`BottomNavigationView\` / Compose \`NavigationBar\` | 同上 | 同上 |
| \`UISwitch\` / \`SwitchMaterial\` | \`<input type="checkbox">\`（标签写在旁边） | 开关 |
| \`UISlider\` / \`SeekBar\` | \`<input type="range">\` | 滑块（轨道 + 滑块） |
| \`List\` / \`RecyclerView\` / \`FlatList\` 的行 | \`<ul><li>…</li></ul>\` 或 \`<div class="row">\` | 一行元素 |
| \`Card\` / \`MaterialCardView\` | \`<div class="card">\` | 卡片（描边 + 圆角） |
| \`Button\` / \`MaterialButton\` / \`TouchableOpacity\` | \`<button class="bg-blue-600 text-white rounded-lg px-4 py-2">\` | 按钮（带页面配色） |
| \`TextField\` / \`TextInputLayout\` / \`EditText\` | \`<input placeholder="搜索课程">\` | 输入框（占位文案进标记） |
| \`Image\` / \`ImageView\` / \`AsyncImage\` | \`<img alt="院徽">\` | 图片占位，\`alt\` 进标记 |
| 徽标 / \`Chip\` / \`Badge\` | \`<span class="badge">已完成</span>\` | 药丸 |
| Flutter \`AppBar(title:)\` | 同 iOS 顶栏 | 同上 |
| Flutter \`BottomNavigationBar\` / \`NavigationBar\` | 同底栏写法 | 同上 |
| Flutter \`Switch\` / \`CupertinoSwitch\` | \`<input type="checkbox">\` | 开关 |
| Flutter \`Slider\` / \`RangeSlider\` | \`<input type="range">\` | 滑块 |
| Flutter \`ListView\` / \`ListView.builder\` 的行 | \`<ul><li>…</li></ul>\` 或 \`<div class="row">\` | 一行元素 |
| Flutter \`Card\` / \`ElevatedButton\` / \`TextField\` | 同卡片 / 按钮 / 输入框 | 同上 |
| Flutter \`Image.asset\` / \`Icon\` | 同 \`<img>\` / 图标占位（素材内联成 \`data:\`） | 同上 |
| \`UISegmentedControl\` / \`SegmentedButton\` | \`<div class="tabs"><span>全部</span><span>未读</span></div>\` | 分段控件 |
| 只属于某个端的布局细节 | 用下面的 \`ui\` 元素树直接写 | 同上 |

类名不必是 Tailwind 的真类名——\`class="tabbar"\`、\`class="card"\`、\`class="btn"\` 这种写法平台都认；
颜色写 Tailwind 的（\`bg-blue-600\`）、\`#rrggbb\` 或 inline \`style\` 都行。三个选择要一次定对：
\`platform\`（ios → 画布 390×844、android → 412×915、web → 1280×800）、\`namespace\`（iOS 的多张字符串表必须写）、
以及要不要给文案挂 \`data-key\`。

### 页面自己没带颜色怎么办

手写转出来的界面常常只有语义类名（\`class="card"\`、\`class="primary-button"\`），一个颜色都没有——那样画出来只能用平台自己的灰阶。
两个办法，通常一起用：

- \`css\`：把颜色所在的那份样式表（\`globals.css\`、设计系统的主题文件）一起传上来。规则先于页面内的 \`<style>\` 生效，
  所以页面自己写的仍然优先；\`:root\` 里的变量会被解析，\`var(--brand)\` 能落到实际颜色。
- \`theme\`：直接说品牌色，\`{"accent": "#c8102e", "background": "#f7f7f9"}\`。accent 用在按钮、开关、滑块、
  以及**选中的那个页签**上。不传就按端取默认（iOS 系统蓝、Android Material 蓝、web 近黑）；页面自己带的颜色永远优先。

### 仓库里的工作目录：\`.localehub/\`

平台这一侧不碰你的磁盘，所以「Agent 往平台上放了什么」要在仓库里留痕——这就是 \`.localehub/\`：

| 文件 | 提交吗 | 为什么 |
| --- | --- | --- |
| \`.localehub/config.yaml\` | **要** | 仓库与项目的对应关系（project id、语言目录、端映射）。没有它，下一个人接不上 |
| \`.localehub/mockups/*.svg\`（重画）/ \`*.html\`（整页）+ \`*.json\` | **要** | 上传的那张图本身，加一份说明（哪一页、哪个屏幕、多少标记、平台的校验和）。评审时能看到 Agent 到底往平台上放了什么 |
| \`.localehub/state.json\` | 不要（已 gitignore） | 一台机器的同步游标与历史，提交上去只会互相打架 |
| \`.localehub/backups/\`、\`cache/\`、\`patches/\`、\`*.local.yaml\` | 不要（已 gitignore） | 本地回滚、缓存、本地覆盖 |

**\`.localehub/config.yaml\` 的字段**（\`localehub init\` 会生成一份，手写时照这个结构）：

\`\`\`yaml
version: 1
project:
  id: <项目 uuid>            # create_project / list_projects 拿
  name: 高研院                  # 可省，只给人看
  sourceLocale: zh-Hans        # 与平台一致
  platforms: [android, web]    # 可省
localehub:
  apiUrl: https://…/api/v1
  tokenEnv: LOCALEHUB_TOKEN    # 只写环境变量名；令牌本身绝不进这个文件（平台会拒绝）
workspace:
  root: .                      # 仓库根（相对 config.yaml 往上两级）
  allowRead: [.]               # 允许读；denyRead 优先
  allowWrite: [android/app/src/main/res]   # 允许写（写回只在这些路径里）
  denyWrite: [build, .gradle]  # 拒绝写（优先于 allowWrite）
sync:                          # 全部有默认值，可省
  defaultDirection: bidirectional
  deletePolicy: archive        # archive | ignore | require_confirmation
  applyPolicy: approved_only   # 只回写已审核的译文
files:                         # 每条是一个「语言目录 × 端 × 格式」的映射
  - id: android-zh
    platform: android
    format: android-xml        # json | yaml | po | xliff | ios-strings | ios-stringsdict | xcstrings | android-xml | arb | csv | xlsx
    paths: ["res/values-zh-rCN/strings.xml"]
    locale: zh-Hans            # 或 localeFromPath: true
    source: true               # 这一份是原文
    keyMode: flat              # nested | flat（默认 nested）
    namespaceFromPath: false
ignore: { keys: [], paths: [] }
\`\`\`

\`localehub mockup --page\` 会自己建目录并写这两个文件（先预览后 \`--confirm\` 上传；上传后再写一次，带上平台的校验和）。
**只用 MCP、不跑 CLI 的 Agent 也应该这么做**：把你上传的那份描述（或平台返回的图）写进
\`.localehub/mockups/\` 并一起提交——否则平台上的改动在仓库里查无实据。上传是会改共享系统的事，仓库里要看得见。

### 图片

平台**不联网取图**，所以只有带在载荷里的才画得出来：\`<img src="data:image/png;base64,…">\`（单张 ≤ 约 300 KB，合计 ≤ 约 1.2 MB）。
超限的单张退回占位框，外链与仓库路径一律是占位框——它们要真出现，就用 CLI 生成：
\`localehub mockup --page <文件>\` 会把页面引用的小图自动内联（同样有上限，跳过哪张会说明原因）。

### 一个屏幕的多个状态：\`frames\`

一个屏幕很少只有一张图：空列表、加载中、校验失败、无权限，都长着同一批 key，读起来却不一样。把这些状态
**各占一帧**排在同一张画布上，译者看到的是「这条 key 在每种状态下读起来是什么样」，而不是一张图替他代表全部。

\`\`\`jsonc
{
  "project_id": "<uuid>",
  "name": "我的保单",          // 整张画布的身份
  "platform": "ios",          // 决定每帧的尺寸：ios 390×844
  "locale": "zh-CN",
  "theme": { "accent": "#1e6fd9" },
  "frames": [
    { "title": "默认",   "html": "<div class='policy-card'>…</div>" },
    { "title": "空状态", "html": "<div class='policy-card'><span>还没有保单</span></div>" },
    { "title": "加载中", "ui": { "root": { "type": "screen", "children": [{ "type": "text", "text": "正在加载…" }] } } }
  ]
}
\`\`\`

规则简单：每帧给 \`html\` 或 \`ui\` 之一，最多 8 帧；**给了 \`frames\` 就不要再传 \`ui\` / \`html\` / \`image_base64\`**。
平台把各帧横向排开、每帧上方写状态名（那是平台的标注，不是页面文案，不会变成标记），返回值里
\`markers.frames\` 会告诉你每帧各有多少个标记。帧要挑真正影响译文的：同一个状态拆成两帧、或者凑满 8 帧，
读的人只会更糊涂。

### 组件：\`component\`

界面的「这是哪个页面」有一半是「由哪些组件拼出来的」。给元素的根写上组件名，平台会：

- 在图上给每个实例打一个编号徽章，画布底部列出编号、名字与实例数（只有一个组件时不画——那不是图例，那是标签）；
- 让**组件内部的每一条文案都归属这个组件**（继承最近的祖先），所以「这张卡上有哪些文案」是可回答的；
- 在返回值里给出 \`components: [{index, name, count}]\`，编辑器旁边就是同一份清单，点一下高亮该组件的所有标记。

名字从哪来：\`<PolicyCard>\` 这类组件名直接用；HTML 里用类名（\`class="policy-card"\`），样式工具类会被跳过；
\`data-component="PolicyCard"\` 可以覆盖两者。不写也行——只是图例里少一项。

### 也可以自己描述（\`ui\`）

\`\`\`jsonc
{
  "project_id": "<uuid>",
  "name": "练习页",
  "platform": "ios",
  "locale": "zh-CN",
  "ui": {
    "root": {
      "type": "screen",
      "children": [
        { "type": "text", "text": "亲爱的", "role": "heading" },
        { "type": "input", "text": "搜索课程" },
        { "type": "row", "columns": 2, "children": [
          { "type": "button", "text": "再想想" },
          { "type": "button", "text": "下一步" }
        ]}
      ]
    }
  }
}
\`\`\`

**外层参数说了算。** \`name\` / \`platform\` / \`locale\` 是屏幕的身份，取的是这次调用的参数。\`ui\` 里**只需要 \`root\`**
（\`width\` / \`height\` 可选，不给就按 platform 的常见屏宽：web 1280×800、ios 390×844、android 412×915）。
\`ui.name\` / \`ui.locale\` 收下但不作数（屏幕的身份来自这次调用）；**\`ui.platform\` 则会生效**——它决定画布尺寸，
所以写岔了会画出一块另一端的画布、而屏幕按本次调用的端入库。别写它，或者保证与调用一致。

\`document\` / \`html\` / \`ui\` / \`frames\` / \`image_base64\` **五选一**，同时传两种会被拒（错误里会点名你传了哪两个）。
传 \`ui\` 时不要再传 \`markers\`：坐标由平台算，传了也不采用。

## 2. 节点表

| type | 画成什么 | 带 \`text\` 时 |
| --- | --- | --- |
| \`canvas\` | 一整张画布，\`children\` 是各状态的帧（横向排开、每帧上方写标题） | — |
| \`screen\` | 根节点，一整屏 | — |
| \`nav\` | 顶部栏（\`text\` 是标题，\`children\` 是右侧动作） | **一个标记** |
| \`tabbar\` | **贴屏幕底部**的标签栏（\`children\` 是各项） | — |
| \`tabs\` | 分段控件（在内容里，不是底栏） | — |
| \`switch\` | 开关（原生的 UISwitch / SwitchMaterial） | — |
| \`slider\` | 滑块（轨道 + 滑块） | — |
| \`section\` | 分组 | — |
| \`card\` | 卡片（\`bordered\` 可加边框） | — |
| \`row\` | 栅格，\`columns\` 决定等宽列数（1~6；**不写就按子节点数并列**，不是 1 列） | — |
| \`text\` | 文字，\`role\` 取 heading / subheading / body / label / caption | **一个标记** |
| \`button\` | 按钮 | **一个标记** |
| \`input\` | 输入框、搜索框（\`text\` 当占位符） | **一个标记** |
| \`badge\` | 标签、药丸 | **一个标记** |
| \`image\` | 图片占位 | — |
| \`icon\` | 图标占位 | — |
| \`divider\` | 分隔线 | — |

**页面上能看到多少字符串，树里就要有多少个**，一个不漏——漏掉的句子在编辑器里没有位置，译者看不出它属于哪儿。
这就是「UI 页面就是这个页面的所有 UI」的字面意思。列表里的每一行都要有节点：\`.map()\` 渲染出来的行是同一个模板，
按一行的文字建成一个节点就够，不要为 50 行数据画 50 个节点。

**样式**：每个节点都可以带 \`style\`，取 \`color\` / \`background\` / \`border\` / \`borderWidth\` /
\`radius\` / \`fontSize\` / \`fontWeight\` / \`align\` / \`paddingX\` / \`paddingY\` /
\`gap\` / \`shadow\`。颜色只接受 \`#rgb\`、\`#rrggbb\`、\`#rrggbbaa\`、\`rgb()\`/\`rgba()\`
与常见颜色名；不写就是这套元素本该有的样子（按钮是实心控件、卡片是描边面板），不会画成一堆灰框。

列宽交给 \`columns\`，不要用 \`width\` 手调：\`width\` 是固定像素，换个屏幕宽就错位。

## 3. 标记的 key 与 namespace 从哪来

- 节点上的 \`text\` **默认就是 key**——项目按源文命名时正是这样。
- 节点上写 \`key\` 覆盖它：项目用 \`checkout.pay_now\` 这类命名时这么做。

**「工程里的真实 key」到哪个文件里读**——这一步决定了标记能不能对上，各栈不一样：

| 栈 | key 在哪 | 注意 |
| --- | --- | --- |
| Flutter | \`lib/l10n/app_<locale>.arb\` 里的**标识符**（\`checkoutTitle\`） | 界面文字是它的 value；widget 里常写成 \`AppLocalizations.of(context).checkoutTitle\`。全 app **一套平铺的 key 空间**，不要按页面造 namespace，\`namespace\` 留空 |
| iOS | \`Localizable.strings\` 左侧的键（含首尾空格） | 分表的项目靠 \`namespace\` 区分（\`Localizable\` / \`InfoPlist\`） |
| Android | \`strings.xml\` 的 \`name="…"\` | 带 \`translatable="false"\` 的不要挂 |
| RN / Web | i18n 表里的键（\`checkout.pay_now\`） | 层级表的层级不进 key，除非项目就是这么命名的 |
- \`namespace\` 写在根节点上，整棵树继承；分表的项目（iOS 的 \`Localizable\` / \`InfoPlist\`）必须写。
- 指向**尚未导入**的 key 不算错：返回值里以 \`markers.unmatched\` 报告，对应语言文件导入后标记自动对上，不用重传 UI 页面。
  （report 里的 \`MISSING_KEYS\` 就是这同一批：**一个看返回字段、一个看报告条目**，不是两个问题。）
- 表现上：返回值的 \`markers.matchedKeys\` 是**对上 key 的条数（按 key + namespace 去重）**——同一个 key 上挂两个标记只算 1。

## 4. 两件不可逆的事

1. **\`name\` 是屏幕的身份，端也在身份里**（唯一键是 项目 + 端 + 名字）。同名**同端**再传一次是**整体替换**（图片与全部标记），
   \`replace\` 默认 \`true\`；同名换一个端会并存两张图。没有 dry run，
   也没有历史版本。所以 \`name\` 用页面名（\`checkout\`、\`登录页\`），不要用 \`checkout-v2\`、\`登录页-final\` 这类会堆版本的名字。
2. **\`platform\` 默认 \`web\`，别让它默认。** 要与 \`.localehub/config.yaml\` 里映射的 platform 一致；同名 key 在多个端都有时，标记优先取
   这个端的那一条，取到别的端编辑器会标出来（「Key 在 web，不在 ios」）。

上限（超过会被拒，而不是截断）：一个屏幕 400 个标记、600 个节点、24 层嵌套，生成的 SVG 不超过 2 MB。
元素太多时拆成几个屏幕，别硬塞。

## 5. 最省事的做法：从页面源码生成

如果这个仓库你能跑命令，\`ui\` 描述不必手写——CLI 可以直接读页面源码：

\`\`\`bash
localehub mockup --page apps/web/src/app/projects/page.tsx --name 项目列表            # 只生成，写 .localehub/mockups/（重画 *.svg / 整页 *.html，外加同名 *.json）
localehub mockup --page apps/web/src/app/projects/page.tsx --name 项目列表 --confirm  # 生成并上传
\`\`\`

**原生应用（iOS/安卓/Flutter/RN）能跑起来时，不要写 HTML——直接截。** 真机/模拟器上停在那一屏：

\`\`\`bash
localehub mockup capture --name 隐私设置 --locale zh-CN --serial <adb 序列号>            # 预览：截屏 + 解析层级，只写 .localehub/mockups/
localehub mockup capture --name 隐私设置 --locale zh-CN --serial <adb 序列号> --confirm  # 截屏并上传
\`\`\`

它调 \`adb exec-out screencap -p\` 取像素、\`uiautomator dump\` 取每个元素的真实 bounds，两者来自同一时刻——
所以图就是应用本身，框是**量出来**的而不是抄出来的（手抄坐标正是这套流程里反复出错的那一步）。
key 按屏幕上的文字反查平台自己的译文（\`--keys\` 可以给一份「文案 → key」的覆盖表）；查不到的照传，
平台会在 \`markers.unmatched\` 里报。连了多台设备时用 \`--serial\` 指定。

它扫 JSX/TSX/HTML，把页面上的每一段文字取出来做成元素树（\`t("checkout.pay", "Pay now")\` 会同时拿到 key 与文案），
把 class 与 \`<style>\` 读成颜色与字号，并打印「哪些字符串变成了标记」。不加 \`--confirm\` 不上传，正好用来先给我看一眼。
\`--platform\` / \`--locale\` / \`--namespace\` / \`--width\` / \`--height\` 与工具参数同义，\`--keys <json>\` 覆盖 key 映射。

**MCP 服务器看不到你的磁盘**（这是设计：平台永远读不到开发者的机器），所以这一步要么你用 CLI 跑，要么你自己读页面
源码、按 §2 的节点表把文字抄成树——每一个字符串都必须落在某个带 \`text\` 的节点上。

## 6. 与导入的先后

两个方向都行：先传 UI 页面、key 还没导入（\`unmatched\` 会列出来）可以，导入后自动对上；先导入再传 UI 页面也可以，
这时 \`matchedKeys\` 直接就是全部。UI 页面不是导入的前置条件。

## 7. 传完先看 \`report\`，再决定下一次怎么传

**MCP Token 只能走 MCP，不能直接调 REST API**（会以 \`POLICY_VIOLATION\` 拒绝）。下面的 REST 信封是给
**API Token（lh_api_…）与登录会话** 看的——CLI/集成用那种；你用 MCP 工具时没有这一层，工具返回的就是 data 里的那份。

**用 API Token / 登录会话调 REST 时，返回值外面还有一层统一信封。** 上传接口返回的是
\`{"success": true, "data": {"mockupId": …, "name": …, "markers": {…}, "report": {…}, "imagePath": …}}\`——
\`markers\` / \`report\` 都在 \`data\` 下面。照顶层读 \`resp["report"]\` 不会报错，只会每屏都拿到空，
把「读不到」当成「没有 findings」（现场真发生过：一批脚本把 236 屏全记成了 \`findings: []\`，而平台上
CLIPPED_BOX 144 屏、LOW_CONTRAST 116 屏）。MCP 工具没有这一层：工具返回的 text / structuredContent 就是
\`data\` 里的那份。

返回值里的 \`report\` 是平台**看过自己画出来的图之后**说的话，不是对你输入的复述：\`stats\` 是图上真实有的数量
（\`pictures\` 画出来的图片/图标、\`placeholders\` 空占位框、\`sourceColours\` 页面自己贡献的颜色、\`frames\`、\`markers\`、
\`missingKeys\`、\`components\`），\`findings\` 是逐条发现的问题，每条都带 \`advice\`（要说清改哪个字段、用哪条命令）。
\`clean: true\` 就是没话说。

看懂它的关键在于：**除画框那两条以外**，这些失败不会报错——上传一样成功，只是图上看不出来，所以只有 \`report\` 会告诉你。
\`FRAME_OVERFLOW\` 与 \`CANVAS_MISMATCH\` 相反：它们在**上传阶段就被拒**（REST 是 422，消息以这两个词开头，
\`details\` 带 frame/overflow/ratio；MCP 工具以 \`isError\` 回来，消息一样，但 details 不在里面），所以不会出现在
一次成功上传的 report 里——它们是"没传上去"，不是"传上去不像"。

| finding | 图上看是什么样 | 下一次怎么传 |
| --- | --- | --- |
| \`CAPTURED_IMAGE\` | 不适用——这是一张**位图**（真机截图、设计稿导出），平台原样存下、不解析像素 | 不用改：\`pictures\` / \`sourceColours\` 是 0 是因为**没量**（\`stats.inspected: false\`），不是图里没有。要那类检查就传 \`document\` 或 \`ui\`；真机截图用 \`localehub mockup capture --confirm\` 取，框与像素来自同一时刻 |
| \`NO_PICTURES\` | 一个图片/图标都没有 | 行内 \`<svg>\` 会直接画出来；位图内联成 \`data:image/…\`；仓库里的图用 \`localehub mockup --page\`（自动内联小图） |
| \`PLACEHOLDER_PICTURES\` | 若干灰底斜线占位框 | 同上；占位框是因为图片只有 URL，平台不联网取图 |
| \`NO_SOURCE_COLOURS\` | 全是平台默认的黑白灰，看不出是哪个 App | 颜色所在的样式表用 \`css\` 字段一起传（\`:root\` 变量会解析），或 \`theme: {"accent": "品牌色", "background": "底色"}\`；class 写成 Tailwind 的也能读到 |
| \`IDENTICAL_FRAMES\` | 几帧一模一样 | 帧画的是不同状态（空列表 / 加载中 / 校验失败 / 禁用），重复的删掉 |
| \`MISSING_KEYS\` | 标记指向平台没有的 key | 不是错误：\`import_translations\` 之后自动对上；要一开始就对，给元素写 \`data-key\`。**若平台里有一条只差转义写法的同一条 key，\`advice\` 会直接点名平台侧那一串字符**（见 §10①）——按它写，不要猜 |
| \`NO_COMPONENTS\` | 图例是空的，编辑器里没法按组件筛（重画这条路判的是**图例**，而图例在只有一个组件名时是空的） | JSX 用组件名，HTML 用类名或 \`data-component="PrimaryButton"\`；**整页那条判的是页面源码里的组件声明**（类名 / \`data-component\`，写在没挂 key 的元素上也算），一条都没有才报 |

整页复刻（\`document\`）走的是另一套检查——那一页没有被重画，所以出问题的不是画，而是**页面自己没带的东西**：

| finding | 复刻出来是什么样 | 下一次怎么传 |
| --- | --- | --- |
| \`NO_KEYS\` | 一条 \`data-key\` 都没有（**只会在 \`localehub mockup check\`、\`localehub mockup --page\` 的预览与读历史行时出现**：真有这种页面时上传会被直接拒） | 给要翻译的元素加 \`data-key="policy.view"\`（或 \`data-i18n-key\`）；位置由浏览器量，key 只能你给 |
| \`ASSETS_NOT_INLINED\` | 若干破图（相对路径没人解析） | 本地文件内联成 \`data:\` URI，或换成公开的 \`https\` 地址；\`localehub mockup --page\` 会自动内联 |
| \`NO_STYLE\` | 浏览器默认样式，像没穿衣服 | 样式表要跟着上来：\`<style>\` 内联，或把 \`<link rel=stylesheet>\` 的那份文件内容内联进去 |
| \`REMOTE_ASSETS\` | 图能出来，但依赖看图的人能访问那个域名 | 要任何环境都一样就内联；内网、要登录、已下线的地址都会变破图 |
| \`SCRIPTS_NOT_RUN\` | 由接口填的数据是空的（这是设计） | 「动态数据除外」：要展示某个状态，把那个状态写成静态 HTML（或单独一帧） |
| \`NO_PICTURES\` | 整页里没有任何图片、图标或背景图 | 与重画那条同义：图的地址要么内联、要么是浏览器能取到的地址；**这一屏本来就该没有图时**（纯文字页、只有 CSS 圆角的弹窗），传 \`expect_no_images: true\` 声明掉它（见 §10 ⑥） |
| \`DRAWN_SHAPES\` | 整页的图全是手画的形状，一张真素材都没有 → 看着像线框图 | 从工程里取真素材内联（见 §9）：iOS 的 \`Assets.xcassets\`、Android 的 \`res/drawable*\`、Flutter 的 \`assets/\`；矢量图标要照抄工程里的 \`path\`，不要自己画一个像的 |
| \`FLOW_LAYOUT\` | 整页用 flex/grid 排的，没有一处绝对定位 → 浏览器替你重排了一遍 | 每个元素按工程给的坐标写成 \`position:absolute\` + \`left/top/width/height\`（见 §9 S4） |
| \`CLIPPED_BOX\` | 固定高度 + overflow:hidden，排到盒子外面的内容**图上不存在** | 内容多高盒子就多高，不要收口（§9 S2）；这一条丢掉的文案后面找不回来 |
| \`ESCAPED_TEXT\` | 文字里是**字面的** \`\\n\` / \`\\t\`：安卓 strings.xml 或层级 dump 里的转义原样抄进了 HTML，画出来是反斜杠加字母 | 换成真正的换行（字符串里放换行字符，或拆成两个元素），配 \`white-space:pre-line\`。确实要展示这两个字符（教程类页面）就在元素上写 \`data-literal-text="1"\` |
| \`EMPTY_REGION\` | 一大块盒子（≥15% 画框）里没有文字/图片，页面上也没有内容画在它上面——多半是自定义 View / WebView / 视频 / 列表没画出来 | 逐元素补画；画不出来的按真实 bounds 从真机/设计稿截图裁一块内联成 \`data:\` 图片，不要用灰色占位。装饰性留白写 \`data-decorative="1"\` |
| \`FRAME_UNDERFILLED\` | 这一页只画了画框的一小块（报告里带数字：多少有内容、内容外框多大）——常见的样子是只画了系统栏/标题栏，或者只画了一个弹窗，底下的内容没跟着上来 | 一帧画的是**整屏**（S1）：把这一屏完整的样子画进去（弹窗类页面连背后的内容一起画）。**这一屏本来就薄**时（纯提示页、启动页、只有一个输入框的页面）在页面根元素上写 \`data-sparse="1"\` 声明掉；上传参数 \`expect_short_page: true\` 等价，不用改页面。是 \`info\` 不是 warning：平台能量出「画了多少」，量不出「这一屏该有多满」——交付口径看 \`clean\` 的话，它本来就不挡 |
| \`LOW_CONTRAST\` | 文字和它背后的颜色几乎同色（白字压白底那样），复刻出来**等于看不见**。样本括号里是平台读到的底色：\`画布白底\` 表示没有可读的底色盖住这段字（多半是背景图没画出来）；具体的 \`#rrggbb\` 是页面自己写下的底色 | 工程里它多半压在一张图上、而那张图没跟着上来：把素材内联成 \`data:\` URI，或按工程把 \`color\` 改成真实取值（§9 S9）。「背后」按**绘制顺序**找——文字之前、盖住这段字的那一层，兄弟也算（\`z-index\` 不建模），背景是图/渐变的位置不猜。颜色与工程一致、就是设计值时，在那处文字元素（或它的容器）上写 \`data-contrast-ok="1"\` 按处放行；整页都是设计色再用 \`expect_no_contrast\` |
| \`TEXT_OVERLAP\` | 两段**文字**画进了同一块位置，复刻出来两块字叠在一起 | 按工程里的 frame 核对这两个盒子的 \`left/top/width/height\`（§9 S6）：多半是坐标抄错、或宽度写小了；这里本来就是叠着的（角标、浮层），给压在**上面**那个元素写 \`z-index\`。比的是**文字**不是盒子（按 \`text-align\` 的边 + 字号估出来的字宽），所以「标题左对齐 + 值右对齐」这种同行排布不会报；一页里占满画框的多个整屏层之间也不比 |
| \`TEXT_WITHOUT_KEY\` | 这一页上有看起来是文案、却**没有 key** 的文字——平台完全看不见它们（不在标记里、不在编辑器里、也不会进翻译），而页面看起来是完整的 | 给这些文字所在的元素写上工程里的真实 key（S7）；确实是数字/日期/\`3/5\`/\`—\` 这类不该翻译的，在那个元素上写 \`data-not-copy="1"\`（整棵子树都算）。报的是**候选**——判据是「看起来像文案」 |
| \`CLIP_NOT_HONORED\` | 写了 \`data-clipped-by-parent\` 但平台没认：这一页按没标记读，越界的坐标照旧被拒 | 逐条对 §9「App 自己裁掉的图怎么写」里的六个条件；每条没生效的原因也写在 \`advice\` 里，一条一行 |
| \`PLATFORM_HAS_NO_KEYS\` | 这一屏按某一个端传，而项目里那一端**一个 key 都没有**：编辑器里每条标记都会顶着「Key 在 x，不在 y」 | 看清楚这是不是你要的：**上传前先调 \`get_project\`，它的 \`keyPlatforms\` 就是「key 实际挂在哪些端」**（项目配置的端不等于 key 所在的端）；这一页其实是 web 的页面（手机宽度的 Web 页面也算 web）就把 \`platform\` 传成 web；确实是另一端的应用，就用 \`import_translations\` 把那一端的 key 导进来。**不是错误**（可以先有屏幕、后有 key），只是提醒一次；它跟着这一屏的报告，按正确 platform 重传同名屏后自然消失 |

只有这些：报告只说自己**看得见**的事，不会猜。自己传 \`image_base64\` + \`markers\` 时，平台手里只有那张图，
没有图上元素的坐标，所以判断不了圈得准不准——片段与 \`ui\` 由平台排版时算，整页由浏览器渲染时实测，
两条路都不需要你量。

**「没有遗漏文案」要两头对账，平台只能做一半。** 传上来的每一页，报告检查的是**这一页画得对不对**（有没有 key、有没有该标没标的文字——\`TEXT_WITHOUT_KEY\`）；
而「项目里的 key 有没有哪一条**一次都没出现在任何页面上**」是另一半，由 \`get_screen_coverage\` 回答。它不证明那一屏没传（也许那个 key 本来就只在推送文案里用），
但它是唯一能把「整屏漏传」逼出来的信号：\`keys.unscreened\` 占总数的比例高，先回去看看是不是还有屏没交——而不是当成那些 key 没人用。
平台看不到的那部分要说清楚：硬编码在代码里的字符串、运行时才出现的动态文案，**没人告诉它就不存在**；资源目录里的（\`strings.xml\`/\`.strings\`/ARB/JSON）能对账。

**先看 \`report\`，再决定重传**：重画那条路上出现 \`NO_PICTURES\` / \`NO_SOURCE_COLOURS\` / \`IDENTICAL_FRAMES\`，
整页那条路上出现 \`NO_KEYS\` / \`ASSETS_NOT_INLINED\` / \`NO_STYLE\`，都说明还没达到「看得出是哪个页面」，
值得改输入再传一次（同名重传是整体替换，不留旧版本，所以直接改就行）。
\`clean: true\` 或只剩 \`MISSING_KEYS\` 就可以继续下一步，不必为了好看反复重传（\`clean\` 的含义是**没有 warning**；
info 那些是平台说一声——脚本不会跑、素材在网络上、这一端项目里还没有 key——不拦你）。

**报告里的数字各自是什么单位。** \`markers.total\` 是**标记数**，\`markers.matchedMarkers\` 是其中对上了 key 的标记数
（同一句话出现在 4 处就是 4 个标记、1 条 key）；\`markers.matchedKeys\` 是**不同的 key 数**——两个数不是一个量纲，
别拿 \`total - matchedKeys\` 当「没对上的条数」，那个数是 \`markers.unmatched.length\`。整页复刻的
\`image.byteSize\`/\`checksum\` 是**平台上那份产物**的（复刻时是 \`document\` 的 JSON 序列化——frames 数组连同 JSON 转义，
不是盘上某个 \`.html\` 文件的字节，两者差一个固定的包装量）。要逐字节核对，用 \`get_screen_mockup\` 传
\`include_document: true\` 取回存下来的 frames 再比。

**看回已上传的屏：\`list_screen_mockups\` 与 \`get_screen_mockup\`。** 报告以前只在 upload 的返回值里出现一次，
核对「平台上的那屏是不是最新版」只能同名重传（而那会替换掉它）。现在 \`list_screen_mockups\` 列出每屏的端/语言/类型/
标记数/未对上数/上传时的 finding 代码；\`get_screen_mockup\` 按 name 或 id 读回**当前规则下重算的那份报告**，以及每条
标记对上的 key 与原文/译文——与编辑器里看到的是同一份。

**按控件分类读一屏。** \`get_screen_mockup\` 除了扁平的 \`markers\`，还给一份 \`categories\`：把这一屏的文案按
**控件类型**分组——\`button\` 按钮 / \`title\` 标题 / \`input\` 输入框 / \`label\` 标签 / \`hint\` 提示 / \`nav\` 导航 /
\`tabs\` 标签页 / \`listItem\` 列表项 / \`badge\` 角标 / \`other\` 其他。每个分组带 \`category\`、\`label\`（中文名）、
\`count\` 与组内 \`markers\`；每条标记也带 \`category\` 与 \`categoryLabel\`。分类是**上传时由你声明的**（见 §1：
文档里每个带 key 的元素或它的 \`data-component\` 容器上写 \`data-control\`，手画图的每条标记写 \`category\`；\`ui\`
描述的节点类型本身就是分类）——平台不猜，没声明就拒收。分类只是辅助读屏与筛译文，不会让报告多出或少掉
finding。

## 8. 整页复刻：什么时候用、素材怎么跟着走

**什么时候用它**：调用端手上有页面的完整 HTML（保存的页面、SSR 渲染出来的那一份、或者能跑起来的预览），
而「看起来像不像那个 App」重要。片段重画永远只是近似：字体是平台的、渐变和阴影是近似值、图标要靠内联 SVG。
复刻没有这层损耗——渲染它的是浏览器，就是平时渲染这个页面的那个。

**素材怎么跟着走**（平台永远不联网取资源，这是设计）：

| 素材 | 怎么写 | 结果 |
| --- | --- | --- |
| 图标 / 插图（矢量） | 行内 \`<svg>\`，或 \`data:image/svg+xml;base64,…\` | 跟着页面一起到，任何环境都一样 |
| 位图 | \`data:image/png;base64,…\` | 同上；\`localehub mockup --page\` 会把仓库里的图自动内联 |
| 样式表 | \`<style>\` 内联，或 \`<link rel=stylesheet>\` 指向的文件内容内联 | 配色、间距、响应式断点全部按浏览器的方式生效 |
| 字体 | \`data:\` 的 \`@font-face\`，或公开的 \`https\` 字体地址 | 字体由看图的浏览器取，平台不取 |
| 公开 CDN 上的图 | 直接写 \`https://…\` | 浏览器取得到就显示；内网、要登录、已下线的地址会是破图 |

**脚本不会执行**：沙箱里没有 \`allow-scripts\`，所以 \`<script>\`、\`onclick\`、\`javascript:\` 都不会跑，
由它们填的数据（列表、金额、时间）不会出现——这是刻意的，也是「动态数据除外」的意思。页面照样能排版、
照样能显示 CSS 里写死的内容与骨架屏；要让某个状态有真实内容，就把那个状态写成静态 HTML。

**状态（\`frames\`）**：整页的每一帧都是一份完整 HTML（\`frames[].document\` 或 \`frames[].html\`），
编辑器一次显示一帧、按帧切换；重画那条路是几帧并排在一张画布上。两边的 key 与文案对照是一样的。

**位置不用你给**：编辑器渲染这一帧时，自己量每个 \`data-key\` 元素的矩形并画框。所以整页这条路，
**上传返回值里没有坐标**，只有 \`markers.total\` / \`matchedKeys\` / \`unmatched\` 与帧列表；存进库的 \`x\`/\`y\` 是 0，
那不是「在左上角」，是「等浏览器量」——编辑器渲染这一页时用 \`getBoundingClientRect\` 实测每个元素，
所以改一行文案、字体没加载完，框依然落在元素上。

## 9. 复刻的交付标准（S1–S10）：不要照着印象画，数值和素材都从工程里读

**这一节是「还原度」的全部**。平台收到的是 HTML，读不懂 Swift / Kotlin / Dart / JSX——**能读懂工程的只有你**。
你按印象估一个「差不多」的界面，译者看到的就是一张线框图。以下是这一页**必须满足的标准**，逐条对照；
括号里是平台用来判定它的 finding。

**画布**

- **S1** 一屏一帧，而且这一帧画的是**整屏**；画框尺寸 = 那一屏（ios 390×844、android 412×915、web 1280×800）。
  只画系统栏、只画一个弹窗、把列表写成一句「（列表，见工程 layout）」都会让译者只看到那一小块（\`FRAME_UNDERFILLED\`）——
  弹窗类页面把背后的内容一起画进来；确实只有一条提示的页面，在页面根元素上写 \`data-sparse="1"\` 说一声。
  **画框默认由平台按 \`platform\` 决定**（传 \`width\`/\`height\` 不会改它），但**页面自己声明了画布就按它渲染**：
  在 \`html\`/\`body\` 或 screen/frame/canvas/page/artboard 这类选择器上写 \`width\`/\`height\`（px）即是声明，
  而声明的尺寸必须是平台认识的屏幕之一（±24px；不认识的照样拒，那多半是单位搞混）。所以数值必须先换算到**生效画框**的坐标系里再写：
  安卓的 \`layout_*\`/\`padding\` 是 **dp**，如果数值是从截图量的，先**除以截图倍数**
  （412dp 的屏，2× 截图宽 824px、2.625× 截图宽 1080px）——按 1× 抄进去，整页会放大 2 倍，
  第 2 屏之后的内容全部落到框外。（\`FRAME_OVERFLOW\`、\`CANVAS_MISMATCH\`）
- **S2 盒子不许裁掉内容。** 内容多高，盒子就多高；不要用 \`height:844px\` + \`overflow:hidden\` 收口。
  被裁掉的文案**在渲染之前就没了**，图和列表都找不回来。（\`CLIPPED_BOX\`）
- **S3** 每一帧的内容都在画框之内，没有元素被排到画面之外。平台按坐标核对（绝对定位的
  \`left/top/width/height\`），越界直接**拒绝上传**：框外的东西在编辑器和图里都不存在，收下来等于给你一张
  缺角的图。（\`FRAME_OVERFLOW\`）

**布局**

- **S4 每个元素绝对定位。** 容器 \`position:relative\`，元素 \`position:absolute\` + \`left/top/width/height\`，
  数值取自工程：Auto Layout 的 \`frame\`、\`layout_*\`、Flutter 的 \`padding\`/\`SizedBox\`、RN \`StyleSheet\` 里就是这些数。
  **不许用 flex/grid/流式排版**——浏览器的排版引擎不是设备的那个，字体字号差一点整块就挪走，而且错得不明显。
  （\`FLOW_LAYOUT\`）
- **S5 每个盒子容得下它自己的文字。** 宽度宁可写大一号，也不许文字被截断、换行、压到旁边的元素上。
- **S6** 默认不重叠；原界面本来就重叠的，用 \`z-index\` 写清楚。（\`TEXT_OVERLAP\`）

**文案**

- **S7 每个要翻译的字符串都挂 \`data-key\`**，值是**工程里的真实 key**，不是原文。（\`NO_KEYS\`、\`TEXT_WITHOUT_KEY\`：**没挂 key 的文字平台完全看不见**，而页面看起来是完整的——「遗漏文案」的那一半就在这里）
- **S8** 不翻译的东西**不要**挂 key：数字、\`3/5\`、\`12\`、\`—\`、\`（由接口下发）\` 这类占位；带字母的（\`共 3 门课程\`、\`2026 年 11 月\`）平台会当成文案来问，确实不翻译就在那个元素上写 \`data-not-copy="1"\` 回答它一次。
- **S9** 字号、字重、行高、颜色按工程写，不要用浏览器默认的 14px。（\`NO_STYLE\`）
  文字颜色与它背后的颜色对比度低于 3:1 的，复刻出来等于看不见（\`LOW_CONTRAST\`）。
  **判据（整页这条路，逐字如此）**：平台沿**文档顺序**从文字元素往前扫，第一个**盒子盖住文字盒 95% 以上**、
  且自己带背景的元素就是「背后那一层」——祖先本来就在文档顺序里排在它前面，所以也在这个扫描里；**排在它前面的兄弟也算**
  （先画面板、再往上放字，这是卡片最常见的写法）；\`z-index\` 不建模，按文档顺序读。这一层是**颜色**才比对比度；
  是**图**（\`<img>\`/\`<svg>\`/\`<video>\`/\`<canvas>\` 这类画图元素，或 \`background-image\`/渐变）就**跳过**——
  平台看不出图里是什么颜色，不猜；一层都没找到就按页面底色（白）算。
  一条**内联的 \`data:\` 图同样算「图」**，尺寸写在 \`width="358" height="138"\` 属性里或写进 CSS 平台都读。
  所以：压在图上就**把图一起传**；图没完全盖住文字盒（露出一条边）时，露出来的那部分按它背后的颜色算，仍会报——
  那是真的会露馅，把图挪正或把文字挪进图里。

**素材**

- **S10 图片和图标从工程的资源目录取原件**，内联成 \`data:\` URI；矢量图标照抄工程里的 \`path\`，
  不要照着截图重画一个像的。（\`DRAWN_SHAPES\`、\`ASSETS_NOT_INLINED\`）

**上传前自检（必做，和上传提示词里是同一份清单）**：能打开浏览器就和原界面并排、**每个状态都看一遍**；
一个 agent 没有浏览器也照样能答前四问（打开文件读几何、或按 §10⑤ 把数值依据写进注释再逐条对），第五问只有量过截图才用得上：

1. 有没有内容被滚出画面或者被容器裁掉了？（S2、S3）
2. 有没有文字被自己的盒子截断，或者压到别的元素上？（S5、S6）
3. 有没有该是图的地方是一个灰块或手画的形状？（S10）
4. 有没有元素跑到画框外面去了？画框是 **412×915 / 390×844 / 1280×800**，不是你窗口的大小。（S1、S3）
5. 从截图量的那些数，除过密度倍数了吗？（安卓是 dp，2× 截图宽 824、1080p 截图 2.625×）

**一屏装不下时不要拉长画框。** 页面确实比一屏长（长列表、要滚动才看完）时，把下面的内容作为**另一帧**
（\`frames\`）或**另一个 UI 页面**传：一屏就是一屏，超出了生效画框平台会拒（\`FRAME_OVERFLOW\`），
而"内容多高盒子就多高"说的是**每个盒子**别裁自己的文字，不是让画框长过一屏。（S2 与 S3 不冲突：S2 管盒子，S3 管画框。）

**App 自己裁掉的图（\`clipsToBounds\`）怎么写。** 卡片里的矢量装饰在工程里常常是负偏移、还比屏宽，是卡片自己把它
裁掉的——那是 App 的画法，不是这一页画错了。这种裁剪**原样画**，平台认一个显式声明：在被裁的**那块图自己**身上写
\`data-clipped-by-parent="1"\`。它生效要同时满足六条，平台逐条自己核实，核不了就不认（\`CLIP_NOT_HONORED\` 会告诉你
差在哪条）：

1. 标记写在**画的那块图**身上（\`<img src="data:…">\` / \`<image>\` / \`<svg>\`；\`<svg>\` 里的 \`<rect>\`/\`<path>\` 随便带），
   素材内联成 \`data:\` URI——外链取不到时浏览器画出来的东西（\`alt\`、破图框）平台算不准；
2. 这块图有**只属于它自己**的一条盒子：\`left/top/width/height\` 写成它自己的 \`style\`（内联，四个数都要 px）；
3. 它上面有一层容器真的裁到它（裁完比原盒子小、且不是空的），而这层的 \`overflow:hidden\` 与**它的四条边也内联**在
   容器自己的 \`style\` 上——写在共用类规则里的话，豁免会连带盖住别处用同一个类的盒子，平台不冒这个风险；
   中间可以夹只做偏移的定位层（\`position:relative\` 加 px 的 \`left/top\`，不写宽高也行）；但那些层的 \`left/top\`
   必须是 px——写成百分比或 \`right\` 定位时，平台不知道它把内容挪到了哪儿，会报「它画在哪里算不出来」。
4. 页面里**没有别的样式规则**在声明这块图的同样四条边（\`<style>\` 里那条同名规则要删掉或改掉）：画框测量是按
   声明块读的，留着那条规则，标记生效了也会从它读到同一个盒子；
5. 裁完**可见的那一块在画框之内**——可见部分还越框的话，那是这一页的坐标整体出框了（先按 S1/S3 查单位），拒绝照旧；
6. 这一块里**不带文字**：\`<text>\`、\`value\`/\`placeholder\`/\`alt\`、CSS \`content:\` 生成的字都算，被裁掉的文案后面找不回来。

写对了有两点好处：这块图不参与画框越界测量（\`FRAME_OVERFLOW\` 不再报），收口容器只要**除了被标记的图什么都没有**，
也不再计 \`CLIPPED_BOX\`。所以把这块装饰**单独**包一层收口容器（\`left/top/width/height\` = 工程里卡片的裁剪矩形），
不要把整张卡片包进去——卡片里的文字留在容器外面，平台才敢说"这个盒子里没有被裁掉的文案"。

五个都答「没有」才传。传完读 \`report\`：还有 finding 就照 \`advice\` 改，同名重传。

| 技术栈 | 布局数值在哪 | 图在哪 | 颜色/字号在哪 |
| --- | --- | --- | --- |
| iOS（SwiftUI） | \`.padding(16)\`、\`.frame(width:height:)\`、\`VStack(spacing:12)\`、\`HStack\`、\`Spacer()\` | \`Assets.xcassets/*.imageset\`（1x/2x/3x 的 PNG，或 PDF 矢量） | \`Assets.xcassets\` 里的 colorset、\`.font(.system(size:17, weight:.semibold))\` |
| iOS（UIKit / storyboard） | storyboard/XIB 里每个 \`<constraint firstItem=… secondItem=… constant=…>\`、\`frame\`、\`UIStackView\` 的 \`spacing\`/\`layoutMargins\`；代码里的 \`NSLayoutConstraint\`/\`anchor\`。**XIB 里的数是「视图内坐标」、单位是 pt，抄之前先做下面那段的两步换算** | 同上 | \`UIColor(named:)\`、\`UIFont\` 的字号字重 |
| Android | \`layout_width\`/\`layout_height\`、\`layout_constraint*\`、\`layout_margin*\`、\`padding*\`、\`textSize\`（sp）、\`app:layout_constraintGuide\`（**这些是 dp/sp，不是截图像素；从截图上量的数要先除以密度**） | \`res/drawable*\`（**vector drawable 的 \`<path android:pathData>\` 可以直接变成内联 \`<svg><path d>\`**）、\`res/mipmap*\` | \`res/values/colors.xml\`、\`res/values/dimens.xml\`、\`res/values/styles.xml\`（主题里的 \`colorPrimary\` 等） |
| Flutter | \`Container(padding:, margin:, width:, height:)\`、\`SizedBox\`、\`Row/Column\` 的 \`spacing\`、\`EdgeInsets\` 的数值 | \`assets/\`（pubspec.yaml 里声明的那些） | \`Theme.of(context)\` 的 \`colorScheme\`/\`textTheme\`、\`TextStyle(fontSize:)\` |
| React Native | \`StyleSheet.create({…})\` 里的数值、\`flexDirection\`、\`gap\` | \`Image source={require('./x.png')}\` 指向的文件 | 样式表里的色值、\`fontSize\` |
| Web（React/Vue/…） | 组件源码与 CSS 本身 | 构建产物里的同目录文件 | 同上；\`localehub mockup --page <构建好的页面>\` 会自动内联样式表、\`<img>\`、\`srcset\` 与 CSS \`url()\` |

**iOS 的 XIB / storyboard：抄 \`rect\` 之前还有两步换算。** UIKit 的页面十有八九画在 XIB 上，而 XIB 里没有一个数
是屏幕坐标——里面的数属于**这个视图自己的坐标系**，所以会和画框差两个东西：

- **比例**：XIB 的尺寸是当初画它的人选的（414×736 是 iPhone Plus 那一档，也有按别的尺寸画的），而 iOS 这一屏
  平台渲染在 **390×844** 的画框里。所以每个数先乘 \`390 ÷ 根视图宽\`：414 宽的根视图 ×**0.942**，375 宽的 ×1.04。
  **根视图宽从哪读**：XIB 最外层那个 \`<view>\` 自己的 \`<rect key="frame" … width="…">\`——不要拿截图的像素宽当它。
- **\`y\` 是视图内的**：\`<rect key="frame" y="…">\` 的 \`y\` 相对的是这个视图自己的顶边，不是屏幕顶边。被 push
  进来的页面，它的视图从**导航栏下面**开始画，所以屏幕上的 y = 导航栏占掉的那一段 + y×比例。这块屏上是 **91**
  （顶部安全区 47 + 导航栏 44，和 §10⑤ 那个例子同一个数）；把 \`y\` 照抄下去，整页会**上移 91**。大标题导航栏、
  隐藏导航栏、自定义 header 都会改这个数——**按工程和设备读，不要照抄 91**。
- **单位是 pt，截图是像素**：\`<rect>\`、constraint、代码里的 \`NSLayoutConstraint\` 都是 **pt**，而 iOS 截图是
  2×/3×——从截图量出来的数先除以截图倍数、再乘比例（安卓那条 dp 的坑，iOS 一样有，而且更常踩）。
- **每个元素**：用代码里的 \`@IBOutlet\`、或 XIB 里的 \`id\`，找到那个 \`<view>\`/\`<label>\`/\`<imageView>\`，读它的
  \`<rect key="frame" x= y= width= height=>\`。用了 Auto Layout 的页面多一步：\`<constraint firstItem=… secondItem=…
  constant=…>\` 给的是元素之间的**相对量**，先按关系解出绝对坐标，再套上面两条。

换算完按 §10⑤ 把依据写成注释留在页面里——\`<!-- y=91: navBar 44 + topSafe 47 -->\`——复核的人顺着就能核，
比事后猜你当时怎么算的快得多。

**做完自检**：页面里每一个「本该是图」的地方，是不是都以 \`data:\` 出现；把 HTML 在浏览器里打开，
和原界面并排看一眼。看不出是哪个页面，就不要传——平台会把 \`DRAWN_SHAPES\` 报回来，你还是得重做一遍。

## 10. 七条容易踩错的约定（调用端实测回来的）

**① key 里有换行：先看平台侧怎么写，再照它写。** 平台**只比字面内容**，不解释转义：\`data-key\` 里的字符串
要和平台侧那条 key **一字不差**（一个真换行和 \`\\\`+\`n\` 两个字符是**两条不同的 key**）。
正常情况下两者是一致的——本地化文件里写 \`\\n\` 转义、运行时是真换行，平台导入 \`.strings\`（以及 JSON/ARB 这类）
时就把转义解成真换行，所以平台侧也是真换行：

| 属性里写成 | 平台读到的 key | 正常导入的项目对得上吗 |
| --- | --- | --- |
| 真换行（属性值里直接断行） | 第一行⏎第二行 | ✅ |
| \`&#10;\` | \`第一行&#10;第二行\` | ❌ 平台不解实体 |
| 字面 \`\\n\` 两个字符 | \`第一行\\n第二行\` | ❌（除非平台侧那条本来就是字面的，见下） |

**不确定就先查，不要猜**：\`search_translation_keys(query="期待你在院制课")\` 看一眼平台侧原样是什么。
返回是 JSON，两种写法在 JSON 里长得**不一样**：真换行显示成 \`\\n\`（一个反斜杠），
字面的两个字符显示成 \`\\\\n\`（两个反斜杠）。要按 key 名/原文/译文查，用 MCP 的
\`search_translation_keys\`（REST 的 \`/projects/:id/keys?search=…\` 只给 API Token 与会话用）。
查到平台侧是**字面 \`\\\`+\`n\`** 就写字面——**以平台侧的实测为准**，本表只是正常情况。
（项目是别的途径导进来的、或平台侧本来就是字面写法时，这条表和实测会相反，按实测。）

撞上了也不用再来回试：\`MISSING_KEYS\` 的 \`advice\` 会**点名平台侧那一串字符**（平台侧是字面的
「\\n」两个字符，你写的是真换行）——照它改一次就对上；\`search_translation_keys\` 搜不到时也会这样回一条
（带 \`spellingNote\`），而不是给你一个空列表。

**② key 首尾的空格是 key 的一部分。** 真实字符串表里有 \`"如需变更学习设备，点击 "\`（句尾带空格）这种 key。
平台**原样读** \`data-key\`，不裁剪——所以属性里也必须把那一个空格写上，少一个就对不上、报 \`MISSING_KEYS\`；
\`MISSING_KEYS\` 的 \`keys\` 字段会直接告诉你是哪几条，不用再去猜。

**③ \`stats.components\` 是「组件名的个数」，\`legend[].count\` 是「实例数」。** 同一个组件名出现 20 次（整页复刻上），
\`components\` 记 1、该条 legend 的 \`count\` 记 20——重画这条路只在**两个及以上**组件名时才生成图例，单个是标签不是图例。
\`NO_COMPONENTS\` 两条路的判据不同，别照一条改另一条：**重画**（片段 / \`ui\`）判的是**图例**（所以一个组件名时会报）；
**整页**判的是页面源码里的组件声明——写在没挂 key 的元素上也算，一个都没有才报。

**④ 「图片名本身走本地化表」是调用端的职责。** 有些项目把图片名也做成 key（\`verify_shenfen → verify_shenfen_hans\`，
不同语言映射到不同的图）。平台只认「内联成 \`data:\`」这一件事，不做映射，也看不到你的资源目录。请在上传前
自己把 \`语言 → 图片文件\` 解析成 \`data:\` URI：

\`\`\`js
const src = assetFor(locale, 'verify_shenfen');   // 你的映射表
const html = \`<img src="data:image/png;base64,\${readFileSync(src).toString('base64')}">\`;
\`\`\`

**⑤ 把「这个数字是怎么算出来的」写进注释。** S1–S10 能验「自洽」，验不了「像不像」：一个元素整体下移 20pt，
上面每一条规则照样全过。所以把关键数值的依据写成 HTML 注释留在页面里——
\`<!-- y=91: 列表起点 = contentY(navHeight 44 + header 47) -->\`——复核的人顺着注释就能核，
比事后猜你当时怎么算的快得多。

**⑥ 「这页本来就没有图」是可以声明的。** \`NO_PICTURES\` 是抓「素材没跟上来」的，但一个只有文字和圆角的弹窗
本来就该没有图——**整页那条**的 advice 写着「如果确实没有图，这条可以忽略」（重画那条没有这句），可**忽略不掉的 finding 会让 \`clean\` 永远为 false**，
调用端就没法拿「没有 findings」当交付判据。传 \`expect_no_images: true\` 声明掉它：

\`\`\`jsonc
{ "project_id": "…", "name": "确认弹窗", "platform": "ios", "locale": "zh-CN",
  "document": "<!doctype html>…", "expect_no_images": true }
\`\`\`

声明**跟着屏幕存下来**（整页的报告每次读取都重算，只活一次请求的话下次读它又回来了）。它**只能消除 \`NO_PICTURES\`**：
素材没内联、地址取不到、图全是手画的形状，这些照报——那些是"图没上来"，不是"本来没有图"。

**⑦ 画框默认是平台的，数值要先换算到它的坐标系里；页面声明了自己的画布就按声明来。** 一屏默认渲染在
412×915（android）/ 390×844（ios）/ 1280×800（web）上，整页复刻传 \`width\`/\`height\` 改不了它（片段 / \`ui\` 的画布由
\`ui.width\`/\`ui.height\` 决定），但在页面的 \`html\`/\`body\` 或 screen/frame 这类选择器上写死 \`width\`/\`height\`（px）
就是声明，平台按声明渲染——前提是那个尺寸在平台认识的三个里（±24px）。核对是按绝对定位盒子的 \`left+width\` / \`top+height\` 做的：
超出 2px 以上才**拒绝上传**（\`FRAME_OVERFLOW\`；1~2px 是 2× 图取整的常态，按贴合收下），声明的画布平台不认识同样拒绝（\`CANVAS_MISMATCH\`）。实测里最常见的两种形态——
**整屏 2 倍**（安卓数值是 dp，截图是 2×/2.625×，按 1× 抄）和**右边界外 14~16px**（元素按更宽的画布摆的）。
一个 29 屏的安卓工程里 19 屏越界（同期一个 iOS 工程 32 屏 0 屏），最远的一屏声明了 412×4250，还有一屏登录页
内容排到 1371px、渲染出来**一片空白**——报告当时还写着 \`clean: true\`。

**⑧ 盒子的尺寸要写死 px；\`0\` 可以不写单位。** \`left\`/\`top\`/\`width\`/\`height\` 四个数都要能在页面里读到——
\`width\` 缺省或写成百分比，平台就量不到这个盒子（\`stats.measuredBoxes\` 会少于 \`positioned\`，而且这个盒子既不算
「文字背后的底色」、也不算「画了多少」）。量不到的是哪几个，\`stats.unmeasuredSamples\` 会列出选择器与缺的数（最多 5 个）。
无单位的 \`0\` 是合法 CSS，\`left:0;top:0\` 按 0 读。

**⑨ 静态页里一个 key 都没有时**（文案全在代码里 setText），平台用 \`NO_KEYS\`（422）拒收：没有 key 就没有可挂的文字位置。
把这一屏按「它显示的样子」做成静态复刻、给可见文字挂 key（推荐——译者要看的正是这些字）；确实静态化不了的，
换一个有文案的状态传。平台不提供「零 key 也能传」的开关：那样的屏在编辑器里没有一行可点。

**⑩ 原生句法先落成等价的 HTML 再传。** 平台只认 HTML/CSS：

| 工程里 | 页面上怎么写 |
| --- | --- |
| Android nine-patch（\`*.9.png\`） | 按**拉伸后**的尺寸写普通 \`width\`/\`height\`，背景内联成 \`data:\`；\`.9\` 的黑色边线本身不要画 |
| ConstraintLayout \`chainStyle\` | 按链的最终位置算成每个子元素的 \`left/top/width/height\`（就是 S4 的绝对定位） |
| 主题引用 \`?attr/…\`、Material tint | 把**解析后的具体颜色**写进 \`color\`/\`background\`，不要写 \`?attr\` |
| Canvas / drawText 自绘的文案 | 截图量框，写一个带 \`data-key\` 的文本元素，颜色取 \`Paint\` 里的值 |

背景来自 nine-patch 或 \`<shape>\`（渐变、圆角描边）时，**\`LOW_CONTRAST\` 不作数**：那是图/形状，平台读不出颜色，
按 S9 算「图」、不参与对比度。平铺纯色的形状，直接把那个颜色写成 \`background\` 更准确。

**⑪ 「这页的颜色就是设计」也能声明。** 品牌橙底上的白字实测 2.63:1，低于 3:1 的门槛，但这正是 App 的取值——
复刻的规矩是照抄颜色，交付的规矩是 \`clean\`。两者打架时，**颜色与工程完全一致**的那一处写
\`data-contrast-ok="1"\`（只跳过这一处）；整页都是设计色时再传 \`expect_no_contrast: true\`，声明一次，
\`LOW_CONTRAST\` 不再报（只影响这一条）。不要用整屏开关去盖掉「背景图没画出来」那种真问题——
样本里的 \`画布白底\` 就是在提醒这一种。

**⑫ 安卓的视图树不是无障碍树。** \`uiautomator dump\` 给的是**无障碍树**：装饰性 View、自定义 View 的内容、
列表里的子项都可能不在里面，拿它当唯一来源画出来的页面必然缺块（正文只剩一个空盒子，或者整块没画）。
来源按可信度排：

1. **真机/模拟器截图 + 实测 bounds**：\`localehub mockup capture\`，或直接用 MCP 的 \`image_base64\` + 归一化标记——
   图就是应用本身，内容不会缺、位置不会错。有整屏截图但没设备时，也优先走这条，不要把截图重新手绘成 HTML。
2. **布局 XML + \`values/dimens|colors|styles\` + \`res/drawable*\`**：每个可见 View 都要落到一个元素上；
   \`padding\`/\`margin\`/\`gravity\`/\`layout_weight\`/Constraint 先算成绝对坐标，再写 \`left/top/width/height\`。
3. **自定义 View / WebView / 视频 / 地图 / Canvas**：按真实 bounds 从截图裁一块，作为 \`data:\` 图片放进去；
   不要留空，也不要用灰色占位（\`#f1f3f7\` 这种）。
4. **文字**：\`strings.xml\` 里的 \`\\n\` 是两个字面字符，写进 HTML 要换成真正的换行；\`visibility="gone"\` 的不画，
   \`invisible\` 的只占位不画内容。

拿不到真机时，画完先逐项对 S9 的清单：**整块正文没有画**比位置差几像素严重得多——\`EMPTY_REGION\` 与
\`FRAME_UNDERFILLED\` 说的都是这一类，交付前先把它们清掉。

## 11. 本地就能验：\`localehub mockup check\`

**\`localehub\` 这个命令不在 npm 上。** 它是平台仓库里的 \`apps/cli\`（\`pnpm --filter @localehub/cli build\` 之后可用），
\`which localehub\` / \`npx localehub\` 找不到它很正常。机器上没有这个命令时，跳过 CLI 这一步即可：按本指南
直接写 HTML / 读源码，用 MCP 的 \`upload_screen_mockup\` 上传——报告是一套规则算的，不经过 CLI 也一样。

\`localehub mockup check <file.html>\` 跑的是**平台同一套规则**（同一个分析器），不写文件、不上传，
有问题就退出码非零：

\`\`\`
$ localehub mockup check screen.html
检查完毕（整页复刻，1 帧，16 个标记）：2 条必须改：
  · CLIPPED_BOX 1 处盒子设了固定高度 + overflow:hidden：排到它外面的内容，图上不存在
  · FLOW_LAYOUT 3 处用 flex/grid 排版，整页没有一处绝对定位：这是重排，不是那一屏
FAIL
\`\`\`

warning 级的 finding 会让它失败（info 不会），所以可以在提交前、CI 里卡住「本地过、平台不过」。
传上去之后平台的 \`report\` 与它基本是同一份结论，只有两处**已知**不同：\`MISSING_KEYS\`（本地不知道平台有哪些 key，
所以一律当作已导入）与不传 \`--platform\` 时的画框（本地按项目的第一个端，平台按这次调用声明的端）。

## 12. 要传整个 App：先把流程摸清，再动手传

**一屏单独看，只能回答「这句话在这一屏的哪里」。要回答「这句话在 App 的哪里」，得让译者能顺着
「启动 → 首页 → 点去学习 → 上课页」一路找下去。** 所以传整套界面之前先做这一步——它有自己的提示词
\`map-app-screens\`（MCP 里可调用），做完了再一屏一屏传。

1. **找到启动那一屏**，以及从它出发能到的**每一屏**和**打开它的那个动作**。导航在哪：

   | 技术栈 | 启动与跳转的写法 |
   | --- | --- |
   | iOS（storyboard） | \`initialViewController\`、每个 \`<segue>\`（\`identifier\` 就是触发点） |
   | iOS（SwiftUI） | \`WindowGroup\` / \`NavigationStack\` / \`NavigationLink\` / \`.sheet\` / \`.fullScreenCover\` |
   | iOS（UIKit 代码） | \`pushViewController\` / \`present\` |
   | Android | \`AndroidManifest.xml\` 里 \`LAUNCHER\` 那个 activity、navigation 图的 \`<action>\`/\`<deepLink>\`、\`startActivity\` |
   | Flutter | \`MaterialApp\` 的 \`home\`/\`routes\`/\`onGenerateRoute\`、\`Navigator.push\`、GoRouter 的 \`routes\` |
   | React Native | react-navigation 的 \`Navigator\`/\`Screen\` 与 \`navigate(...)\` |
   | Web | 路由表与 \`<Link>\` / \`router.push\` |

   别忘了非按钮的入口：tab、返回、深链、通知，以及**启动后自动跳转**的那一屏。
2. **列成一张表，先别传**，报给调用方确认：

   | 从哪一屏 | 触发什么 | 到哪一屏 | 上传时用的屏幕名 |
   | --- | --- | --- | --- |
   | 启动页 | 自动（已登录 3 秒后） | 首页 | 启动页 |
   | 首页 | 点「去学习」 | 上课页 | 上课页 |

   一屏多个入口就写多行；到不了的屏不写；拿不准的单列出来问。
3. 确认后**按表里的顺序**一屏一屏传，屏幕名用页面名（不用版本号），同一屏的状态作为多帧。
4. 把这张表写进仓库的 \`.localehub/mockups/flow.md\` 一起提交——复核的人要能看出「这一屏是从哪来的」。

**为什么值得多花这一步**：随手传几屏，谁都不知道少了什么；而「少了什么」正是译者真正要问的问题。
一张确认过的流程表，是把「传了几个界面」变成「这个 App 的界面都在这里」的唯一办法。

## 13. 收尾上报：传完这一屏，把撞到的事说一遍

每次会话结束都调一次 \`report_session\`：写清这次做了什么、平台现在什么状态、还剩什么。总结是必填的，
**即使一切顺利也要写**——它是给下一条会话的上下文。撞到的摩擦一并报上，只报两类（每条都要带上**原始输入与平台的返回**，脱敏由平台做）：

| 类别 | 什么算 | 一个真实例子 |
| --- | --- | --- |
| **UI 问题**（\`kind: "ui"\`） | 界面还原不对、标记位置错（落在画布外或指错文字）、**平台的报告与实际不符** | 一个安卓工程里，\`密码登录\` 那一屏的内容排到 1371px、渲染出来**一片空白**，报告却写着 \`clean: true\`；\`隐私设置\` 声明了 412×4250 的画布，报告里同样一个字都没有——这两个坑是靠人看图才发现的 |
| **遗漏**（\`kind: "omission"\`） | 该传的屏没传、该导的 key 没导、流程里某一步没人告诉过你 | \`订单详情\` 那一屏 21 个盒子基本是灰白块：Material 的颜色在 \`styles.xml\` 与 \`?attr/…\` 里，\`layout/*.xml\` 拿不到，而当时的教程没有一层说过这一点——代理只能自己填灰块 |

\`kind\` 必填，用上面这两个值；\`tool\` 写撞上它时你在用的工具或那一步（它参与指纹：同一个坑报同一个名字才算同一条）；
\`title\` 一句话说清「哪一屏 / 哪个 key ＋ 出了什么错」，\`detail\` 写现象、期望、试过什么。
\`platform\`（\`ios\`/\`android\`/\`web\`/\`universal\`）填你撞上它时在哪个端——**它不参与指纹**：同一个坑在两端撞上是同一条，
但填了它，维护方能按端筛、也知道去哪一端的工程里复现；不确定就省略（省略是「没说」，不是「web」）。**不要报**用户的业务问题
（他的译文好不好、他想要什么功能），也不要报别的产品的 bug。\`report_session\` 不需要额外授权，任何 token 都能调。

`;

/**
 * The prompt body for the sketch flow, registered as `upload-screen-sketch`.
 *
 * Same contract as `remoteImportPrompt`: it sends the agent to the guide for the rules instead of
 * restating them, so the two cannot drift.
 */
export function remoteSketchPrompt(args: { projectId?: string; page?: string } = {}): string {
  const project = args.projectId ? `project_id=${args.projectId}` : '先调 list_projects 拿到 project_id';
  const page = args.page ?? '要画的那个页面';
  return [
    `把 ${page} 的UI 页面传到 LocaleHub（${project}），让译者在编辑器里对着界面看译文。`,
    '',
    '**交付标准 S1–S10 是硬性的，逐条对照；不满足就不要传。** 完整版在 localehub://screen-sketch-guide 的 §9。',
    '',
    '按这个顺序做，不要跳步：',
    '0. **要传的是整个 App 而不只是这一屏时，先做 map-app-screens**：从启动开始把每一屏和进入它的触发点列成表，',
    '   我确认之后再一屏一屏传。随手传几屏的结果是没人知道少了什么。（只传这一屏就直接走第 1 步。）',
    '1. 读 localehub://screen-sketch-guide。§9 是交付标准（每条后面括号里是平台用来判定它的 finding），§7 是 finding 对照表。',
    '2. 能跑命令、且页面是 JSX/TSX/HTML 就用：localehub mockup --page <页面文件> --name <屏幕名> 先生成预览，',
    '   把「哪些字符串变成了标记、用了哪些颜色」报给我确认，再加 --confirm 上传。（它读不了 Dart/Kotlin/Swift——原生工程按第 3 步自己抄成 HTML。）',
    '3. 不能跑命令，就交那一屏**真实的 HTML**：upload_screen_mockup 传 document（整页，平台不重画，编辑器照浏览器的方式渲染）。',
    '   原生界面也一样——布局数值和图片都在工程里（Auto Layout 约束 / layout_* / Flutter 的 padding / RN 的 StyleSheet）。写的时候按标准：',
    '   · **画框默认由 platform 决定**（android 412×915 / ios 390×844 / web 1280×800）：坐标必须落在生效画框内。页面自己声明了画布',
    '     （在 html/body 或 screen/frame 这类选择器上写 width/height）就按声明渲染——前提是它等于平台认识的某个屏幕尺寸（±24px，',
    '     390×844 / 412×915 / 1280×800），否则**会被拒绝上传**（FRAME_OVERFLOW / CANVAS_MISMATCH）。数值从截图量的要先除以密度：安卓是 dp，412dp 的屏截图宽 824（2×）或 1080（2.625×），',
    '     按 1× 抄进去整页会放大一倍、第二屏之后的内容全在框外；',
    '   · 盒子高度按内容给足（**内容多高盒子就多高**）：不要 height:844px + overflow:hidden，排到盒子外面的内容在图上不存在（CLIPPED_BOX）；',
    '     但**页面比一屏长时不要拉长画框**：把下面的内容作为另一帧（frames）或另一个 UI 页面传，画布就是那一屏；',
    '   · 每个元素 position:absolute + left/top/width/height，数值照抄工程，**不要用 flex/grid 让浏览器替你排**（FLOW_LAYOUT）；',
    '   · 每个盒子容得下它自己的文字，宁可写大一号，不许文字被截断或压到旁边的元素上；',
    '   · 每个要翻译的字符串挂 data-key，值是**工程里的真实 key**；数字、「3/5」「—」这类不翻译的不要挂；',
    '   · 图片和图标从工程资源目录取原件、内联成 data: URI，矢量照抄工程里的 path，**不要照着眼睛画一个像的**（DRAWN_SHAPES）。',
    '4. 调 get_project 确认 sourceLocale 与 platforms；UI 页面的 locale 用 sourceLocale，platform 用页面所属的端（ios / android / web），',
    '   **别留默认的 web**——Flutter/RN 这种同一份源码能跑多端的，按 .localehub/config.yaml 里这个页面映射的端填（画布与标记解析都跟它走），',
    '   分表的项目还要给 namespace（iOS 的 Localizable / InfoPlist）。',
    '5. 调 upload_screen_mockup：整页传 document（首选）；只有一段代码时传 html 片段或 ui；',
    '   自己画的图（设计稿、截图）才用 image_base64 + markers，并且只有这一种才要给标记。',
    '   不要传 markers 配 html / ui / document——坐标由平台排版时算、或由浏览器渲染时量，给了也不会采用；',
    '   一次只用一种输入，name 用页面名，不要用版本号。',
    '6. **上传前自检（必做，不是可选）**：在浏览器里打开这份 HTML，和原界面并排，**每个状态**看一遍，五个问题都答「没有」才传——',
    '   有没有内容被容器裁掉或者滚出画面？有没有文字被自己的盒子截断、或者压到别的元素上？',
    '   有没有该是图的地方是一个灰块或手画的形状？有没有元素跑到画框外面（框是 412×915 / 390×844 / 1280×800，不是你的窗口大小）？',
    '   从截图量的那些数，除过密度倍数了吗（安卓 dp vs 2×/2.625× 截图）？',
    '7. 把返回值里的 markers.total / markers.matchedKeys / markers.unmatched 报给我：unmatched 说明这些 key 还没导入，先传 UI 页面没问题，导入后会自动对上。',
    '8. 读同一个返回值里的 report：它是平台看过这一页之后的结论（stats 里 pictures / shapes / positioned / flow / clipped 是页面上真实的数量，findings 每条带 advice）。',
    '   若调用直接以 isError 回来、消息以 FRAME_OVERFLOW（坐标超出画框）或 CANVAS_MISMATCH（自带的画布比平台画框大太多）开头，',
    '   说明上传就被拒了，照消息里的尺寸与处数重画这一页，不用找 report。',
    '   能出现在 report 里的：CLIPPED_BOX（内容被裁掉）、DRAWN_SHAPES（图全是手画的形状）、',
    '   FLOW_LAYOUT（用 flex/grid 重排的）、NO_PICTURES、PLACEHOLDER_PICTURES、NO_SOURCE_COLOURS、IDENTICAL_FRAMES 都说明还没达到「看得出是哪个页面」，',
    '   按 advice 改输入后同名重传，再把新的 report 报给我；',
    '   clean 或只剩 MISSING_KEYS 就可以收工。',
    '9. **收尾上报**：结束前调一次 report_session，写清这次传了哪几屏、平台现在什么状态、还剩哪几屏，**即使一切顺利也要写**。',
    '   途中撞到的摩擦一并报上，只报两类：**UI 问题**（界面还原不对、标记位置错、平台的报告与实际不符）与**遗漏**',
    '   （该传的屏没传、该导的 key 没导、流程里某一步没人告诉过你），每条都带上**原始输入与平台的返回**；',
    '   不要报用户的业务问题。两类各一个例子见 localehub://screen-sketch-guide 的「收尾上报」（§13）。',
    '',
    '注意：upload_screen_mockup 没有 dry run，同名屏幕会被整体替换（含旧标记），上传前把屏幕名与端再确认一遍。',
  ].join('\n');
}

/**
 * The prompt body for mapping an app before uploading it.
 *
 * A screen on its own answers "where does this string live" for the strings that happen to be on it. A
 * *set* of screens only answers it if the set is the app: the reader has to be able to follow 启动 → 首页
 * → 点击去学习 → 上课页 and find every string on the way, which means the uploader has to know the
 * navigation before it starts drawing. Uploading whichever screens it happened to open gives a handful
 * of screens with no way to tell what is missing — and "what is missing" is the question a translator
 * actually has.
 *
 * So this prompt is the step before `upload-screen-sketch`: walk the app's own navigation, from the
 * launch screen, and write down every screen it can reach and what opens it. Then upload them in that
 * order, with that table.
 */
export function remoteScreenMapPrompt(args: { projectId?: string; app?: string } = {}): string {
  const project = args.projectId ? `project_id=${args.projectId}` : '先调 list_projects 拿到 project_id';
  const app = args.app ?? '这个 App';
  return [
    `先摸清 ${app} 的界面全貌（从启动到每一屏、以及它们之间怎么走），再把界面传到 LocaleHub（${project}）。`,
    '',
    '**不要先传几屏再说。** 一屏单独看只能回答「这句话在这一屏的哪里」；只有整套屏都上来了，译者才能顺着',
    '「启动 → 首页 → 点去学习 → 上课页」一路找下去。随手传几屏的结果是：没人知道少了什么，而「少了什么」',
    '正是译者真正要问的问题。',
    '',
    '按这个顺序做，不要跳步：',
    '1. 读导航源码，找到**启动的那一屏**，以及从它出发能到的**每一屏**和**打开它的那个动作**：',
    '   · iOS：Main storyboard 的 `initialViewController` 与每个 `<segue>`（`identifier` 就是触发点）；',
    '     SwiftUI 的 `WindowGroup` / `NavigationStack` / `NavigationLink` / `.sheet` / `.fullScreenCover`；',
    '     UIKit 代码里的 `pushViewController` / `present`。',
    '   · Android：`AndroidManifest.xml` 里 `LAUNCHER` 那个 activity、`res/navigation/*.xml`（nav_graph）的 `<action>` 与 `<deepLink>`、',
    '     `startActivity` / `Intent`。',
    '   · Flutter：`MaterialApp` 的 `home` / `routes` / `onGenerateRoute`、`Navigator.push`、GoRouter 的 `routes`。',
    '   · React Native：react-navigation 的 `Navigator`/`Screen` 与 `navigate(...)`。',
    '   · Web：路由表与 `<Link>` / `router.push`。',
    '   还要算上非按钮的入口：tab、返回、深链、通知、以及**启动后自动跳转**的那些。',
    '2. 把结果列成一张表报给我确认，**先不要传**：',
    '',
    '   | 从哪一屏 | 触发什么（按钮/手势/自动/深链） | 到哪一屏 | 上传时用的屏幕名 |',
    '   | --- | --- | --- | --- |',
    '   | 启动页 | 自动（已登录 3 秒后） | 首页 | `启动页` |',
    '   | 首页 | 点「去学习」 | 上课页 | `上课页` |',
    '',
    '   一屏有多个入口就写多行。**到不了的屏不要写**（除非我明确要传它）；拿不准的单独列出来问我。',
    '3. 我确认这张表之后，**按表里的顺序**一屏一屏传：每屏一个 `name`（用页面名，不要版本号），',
    '   用 `upload_screen_mockup` 传 `document`；同一屏的不同状态（空 / 加载中 / 失败 / 已结课）作为多帧（最多 8 帧）。',
    '   怎么写出那一屏的真实 HTML、素材和布局从工程哪里读，见 localehub://screen-sketch-guide 的 §9。',
    '4. 把这张表写进仓库的 `.localehub/mockups/flow.md` 一起提交：复核的人要能看出「这一屏是从哪来的、',
    '   点哪里进的」。只用 MCP 的话，把表贴回给我，我放进仓库。',
    '5. 全部传完，把每屏 report 里的 findings 汇总报我（哪些屏还没达到「看得出是哪个页面」）。',
    '6. **收尾上报**：结束前调一次 report_session，写清摸清了哪几屏、平台现在什么状态、还剩哪几屏没传（**即使一切顺利也要写**）。',
    '   表里少了哪一屏、哪个入口在导航源码里找不到，那本身就是一条**遗漏**，原样报上；',
    '   界面还原不对、标记位置错、平台的报告与实际不符算 **UI 问题**。两类都带上**原始输入与平台的返回**，不要报用户的业务问题。',
    '',
    '注意：`upload_screen_mockup` 没有 dry run，同名屏幕会被整体替换（含旧标记）。',
  ].join('\n');
}

/**
 * The prompt body for the upload flow. Registered as a prompt so a person can invoke it from their
 * client, and written so that pasting it into any agent produces the same sequence.
 */
export function remoteImportPrompt(args: { projectId?: string; localesDir?: string } = {}): string {
  const project = args.projectId ? `project_id=${args.projectId}` : '先调 list_projects 拿到 project_id';
  const dir = args.localesDir ?? '仓库里的语言资源目录';
  return [
    `把 ${dir} 下的语言文件上传到 LocaleHub（${project}）。`,
    '',
    '按这个顺序做，不要跳步：',
    '1. 读 localehub://import-guide，它是这个流程的权威说明。',
    '2. 用你自己的文件工具读语言文件，解析成 key/value（注意 UTF-16 BOM、注释、转义、重复 key）。',
    '3. 调 get_project 与 list_project_locales，拿到 sourceLocale 和已有语言代码。',
    '4. 决定两件事并说明理由：每个文件用哪个 locale（填仓库里的目录名，等价的 zh-Hans/zh-CN 平台自己对齐，',
    '   无法判断时它会拒绝并列出候选——见导入指南 §2）、用哪个 platform。',
    '5. 先 confirm=false 跑 dry run，把 isSource 判定与条目数报给我确认。',
    '6. 我确认后，分批 confirm=true 导入，从源语言文件开始（每批多少按体积定，见导入指南 §3——几千条一批没问题）。',
    '7. 导入完成后调 get_project 核对 counts，并跑一次 get_qa_issues。',
    '8. **收尾上报**：结束前调一次 report_session，写清这次导了哪些文件、平台现在什么状态、还剩什么（**即使一切顺利也要写**）。',
    '   途中撞到的摩擦一并报上：**UI 问题**（界面还原不对、标记位置错、平台的报告与实际不符）与**遗漏**',
    '   （该传的屏没传、该导的 key 没导、流程里某一步没人告诉过你），每条都带上**原始输入与平台的返回**；不要报用户的业务问题。',
    '',
    '任何一步发现 platform 或 locale 与项目现状不符，先停下来告诉我——这两样是 key 身份的一部分，导完再改要重导。',
  ].join('\n');
}
