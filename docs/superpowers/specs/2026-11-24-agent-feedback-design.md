# 让 Agent 的摩擦回到平台（设计）

日期：2026-11-24 · 状态：待评审

## 为什么

这个平台现在最重的用户是 Agent：它读仓库、导语言文件、传 UI 页面、写回译文。它一路遇到的摩擦——
工具拒绝了它看不懂的输入、教程说的和平台实际行为对不上、交上来的界面还原不对、某一步没人告诉它要做——
**在会话结束时全部消失**。人拿到一段总结，平台什么都没拿到。

这件事有代价，而且已经被量过。今天修掉的那些，全是**人读文本读出来的**，不是平台听见的：

- 导入建议「5 秒 / 每批 300~400 条」在五个地方写着，真实是 60 秒批量事务、按体积分批；
- 「平台会拒绝 Agent 的批准请求，这是设计」——假的，真相是默认 token 里没有 `translation.review`；
- 一个安卓工程 29 屏里 19 屏坐标越界（最远 4.64 倍），报告却说 `clean: true`。

每一条都是某个 Agent 当时就撞上了、却没有任何地方可以说的东西。这个设计补的就是这条回路。

## 目标

1. **一个 MCP 工具，收尾时调一次**：带一段给人看的总结（做了什么、平台现在什么状态、还剩什么）和 0..n 条问题。
2. **问题分两类**（用户指定）：**UI 问题**（界面还原不对、标记落错位置、素材/颜色没上来、平台的报告与实际不符）
   和**遗漏问题**（该传的屏没传、该导的 key 没导、流程里某一步没人告诉它）。
3. **每条问题带证据**：出错时的**原始输入**与**平台的完整返回**（用户明确要求）。
4. **平台按组织存下来、能看、能归类、能标状态**，据此持续改教学、改工具描述、改平台行为。
5. **教学里加"收尾"这一步**，五个提示词末尾都指向它——不指望 Agent 自己想起来。
6. **读的人也是 Agent**（用户明确定）：维护方用一个 Agent 去读积累下来的报告，然后照着改——改教学、改工具描述、
   改平台行为。所以第一消费面是**给 Agent 读的工具**，不是给人点的页面；页面是为了"看得见"，可以后补。

## 非目标（v1 不做）

- **不自动发现问题**：平台不自己判断"这次上传有问题"，只收 Agent 主动报的。
- **不做平台→Agent 的回话**（下次会话读到"这个坑已修"）。先把"收得到"做实。
- **不做跨组织页面**：本期只有组织内的页；平台团队读全部靠平台管理员身份（见"我定的"第 6 条）。

## 反目标（做到了也算失败）

- **变成流水账或点赞**：这条工具的价值全在"具体、可复现、能改"。描述里必须写明不报什么。
- **成为泄密通道**：证据先脱敏、再截断。**注意**：仓库既有的 `redactForAudit` 只按键名替换
  （`token`/`secret`/`password`/`authorization`/`cookie`…），它**不扫值**——贴进 `detail` 的 token、
  上游错误信息里夹带的密钥都会原样入库。所以这里要比审计严一层：对证据字段再加**按值的**扫描
  （Bearer/JWT/PEM/长十六进制串），命中即替换并标 `redacted: true`。（审计那条路沿用旧机制不动。）
- **要求额外 scope**：默认签发的 token 必须能调它，否则这个回路永远不会响（这是本设计里最容易做错的一步）。

## 约束（仓库既有，不是新决定）

| 约束 | 出处 |
| --- | --- |
| 租户隔离：`organization_id` + RLS | `scripts/append-rls.py` 的 `TENANT_TABLES`，新表要登记 |
| 证据脱敏 | `packages/domain/src/audit.ts` 的 `redactForAudit` |
| MCP 工具定义在三处 | `packages/contracts/src/mcp-tools.ts`（`REMOTE_MCP_TOOLS`、schemas、`REMOTE_MCP_TOOL_SCOPES`）+ `apps/mcp-remote/src/server.ts` 的 `define` |
| 工具计数被钉在多处 | `docs/MCP.md`（22 个工具 / 10 写 12 读）、`README.md`、web 的 `/mcp` 页、`scripts/check-mcp-tool-pages.mjs`、`packages/contracts/src/__tests__/mcp-tools.test.ts` |
| MCP 传输上限 4 MB | `apps/mcp-remote/src/main.ts` |
| 术语 | 产品里叫 **UI 页面**（不是"界面草图"） |

## 他们定的

- 每次对话结束都要有总结（教学的一部分）。
- 提供一个工具，把遇到的问题/bug 报回平台。
- 问题分 UI 问题与遗漏问题两类。
- 报告要带原始输入和平台返回。

## 我定的（他们可以推翻）

1. **一个工具，不拆两个**：对 Agent 来说"收尾"是一个动作。
2. **不加 scope**：任何已认证的 MCP token 都能调（写工具里唯一一个这样的）。组织来自 token，不需要额外授权。
3. **两张表**：`agent_reports`（一次收尾一行：总结、项目、token、计数）+ `agent_report_issues`（一条问题一行：
   类别、工具、错误码、标题、详情、证据、状态、指纹）。
   **状态在行上，triage 动作按指纹下发**：标"已修"就是把该组织下这个指纹的**所有**行一起改，
   所以接口按 `fingerprint` 定位而不是按行 id。修好之后又有人报同一条，进来的是一行新的 `open`——
   页面于是显示"已修 2 条 / 又有 1 条"，**复发本身就是信号**，不是噪音。
4. **指纹**（`fingerprint`）= 哈希（`tool` + `kind` + `error_code` + 归一化 `title` + `screen`）。
   归一化 = **去掉全部空白**（空格、换行、制表都算）、去掉句末标点、ASCII 字母转小写（中文不动）。
   不放宽到「压成一个空格」：同一句话被写成一行还是两行、中间多打一个空格，都是同一条问题，
   而那正是这个指纹要合并的东西。
   `error_code` 因此是 issue 上的**显式字段**（平台返回里就有，Agent 顺手填；没有就空串），
   不去解析自由文本形状的 `response`——解析出来的东西不稳定，指纹会时而撞、时而不撞。
   页面按指纹归并计数，否则同一个坑会被一百个 Agent 报一百遍；返回里也告诉 Agent"这条之前有人报过（共 N 次）"。
5. **证据的尺寸与脱敏**：每条问题的输入与返回各自序列化后 ≤ 4 KB，脱敏后超长则截断并标 `truncated: true`；
   一条问题整体 ≤ 8 KB。
6. **可见性**：报告按组织存、走 RLS；组织内的人看自己的；平台团队（`isPlatformAdmin`）本来就能跨组织读任何项目，
   本期不新开跨组织页面——等有量了再决定要不要单独一页。
7. **上限**：一次调用 ≤ 20 条问题；每 token 每分钟 ≤ 6 次（照现有 MCP 限流的做法），超了明确报错而不是静默丢弃。
8. **总结是必填、问题是选填**：一次收尾即使一切顺利也要调（带总结），这既是"每次对话结束都要做总结"的落点，
   也是让问题有上下文（"当时在干什么"）。
9. **计数与重试**：一次调用里指纹相同的多条合并成一行（该行 `occurrences` 记合并了几条）；
   返回的 `seenBefore` = **本次调用之前**该指纹在组织里的行数，不含本次、不含本组织之外。
   可选入参 `session_id`（调用方自己的会话标识）：同一个 token 在同一天用同一个 `session_id` 再调，
   算同一次收尾——追加问题、更新总结，而不是新开一份。这样网络重试不会把计数灌水；
   不传就是每次一份新的。
10. **限流要新写**：MCP 这条路上现在**没有任何限流器**（`apps/mcp-remote/src/main.ts` 只有 4 MB body 上限），
    REST 那套在 `apps/api/src/common/rate-limit.ts`（Redis，按 actor/token）。所以别"照现有做法"——
   要新加，并且**必须走 Redis**：MCP 服务器是无状态的、会多副本，进程内计数会把 6 次/分乘以副本数。

## 工具形状（草案，字段名待 builder 定稿）

```
report_session({
  project_id?: string,            // 有些摩擦不挂在某个项目上
  summary: string,                // ≤ 2000 字：做了什么、平台现在什么状态、还剩什么
  issues?: [{
    kind: 'ui' | 'omission',      // UI 问题 / 遗漏问题
    tool: string,                 // 哪个工具、命令或步骤（≤ 120）
    error_code?: string,          // 平台给的那个码（FRAME_OVERFLOW / KEY_NOT_IMPORTED …），指纹要用
    title: string,                // ≤ 200：一句话说清是什么问题
    detail: string,               // ≤ 2000：现象、期望、我试过什么、为什么没绕过去
    input?: unknown,              // 出错时的原始输入（脱敏 + ≤ 4 KB）
    response?: unknown,           // 平台的返回（脱敏 + ≤ 4 KB）
    screen?: string,              // 相关的 UI 页面名（可选，用于归并）
    severity?: 'blocker' | 'friction' | 'nit'
  }]
})
```

返回（Agent 拿它去跟人说话）：

```
{ reportId, recorded: 3,
  issues: [{ id, kind, fingerprint, seenBefore: 2 }] }
```

## 读与 triage：给维护 Agent 的两个工具

三个工具，职责分开（一次调用一个动作）：

| 工具 | 谁调 | 干什么 |
| --- | --- | --- |
| `report_session` | 任何 Agent，任何 token | 收尾上报：总结 + 0..n 条问题（带证据） |
| `get_agent_reports` | 平台侧（`isPlatformAdmin`） | 按指纹归并、按状态与出现次数排序地读；**默认只列 open**，出现次数多的排前面——"10 个 Agent 都撞上"比"1 个撞上"更值得先改 |
| `update_agent_report` | 平台侧（`isPlatformAdmin`） | 按指纹把一组标成 `fixed`/`wontfix`，并记一句**改了什么**（改的是哪段教学/哪个工具/哪个提交）——没有这句，下次读的人不知道上一轮修的是不是同一条 |

**跨组织读是平台侧能力，不是租户能力**：报告按组织存、走 RLS，租户之间仍然互相看不见；
维护 Agent 用平台管理员身份读全部——这与"平台管理员本来就能跨组织读任何项目"是同一种权限，不是新开的一类。
组织内自己能不能看，推迟到有人要的时候再定（那时这是个小改动：多一个按组织过滤的读工具）。

**跨组织读怎么落到 SQL**（已查清）：`packages/database/src/tenant-prisma.ts` 有 `withoutTenantScope(fn)`，
它在事务里 `set_config('app.bypass_rls', 'on')`，而 RLS 策略是
`organization_id = current_organization_id() OR rls_bypassed()`。**这个旁路 DB 层不限角色——任何连接都能开**，
所以挡住越权的只有代码里那道 `isPlatformAdmin` 校验；它必须长在 `withPlatformStaff` 内部（`packages/domain` 里
唯一调用 `withoutTenantScope` 的地方），而不是散在每个调用点上。

全部调用点都是**身份管线**（登录、令牌校验、用户查找——那时还没有组织上下文）：本文写作时是 18 处，
加上这次新加的 `withPlatformStaff` 共 19 处（`grep -rn "withoutTenantScope(" --include="*.ts" apps packages
| grep -v /dist/ | grep -v __tests__` 可复现）。你这次是第一处**读租户内容**的调用。

## 页面（本期次要）

组织内的页（照 `apps/web/src/app/settings/audit/page.tsx`）**不是这条回路的必要条件**——回路是"Agent 报 → 维护 Agent 读 → 改"。
所以页面排在工具之后；要做就先做只读的一页（列表 + 按指纹分组 + 计数），triage 全部走工具，
免得同一件事有两个入口、两套权限。

## 教学改动

| 位置 | 内容 |
| --- | --- |
| `REMOTE_MCP_INSTRUCTIONS` | 新增「收尾」一段：结束前调一次 `report_session`，写清做了什么、平台现在什么状态、还剩什么；遇到 UI 问题或遗漏就一并报上，带原始输入与平台返回——平台靠这个改自己 |
| 五个 prompt 末尾 | 各加一步"收尾"（导入/上传/地图/审核/修复） |
| `localehub://screen-sketch-guide` | 新增一小节：什么样的算 UI 问题（附今天这三类实例：报告说 clean 但界面不对、坐标越界、素材没上来） |
| `docs/MCP.md` | 新小节 + 工具计数 22→25、写 10→12（`report_session` + `update_agent_report` 是写，`get_agent_reports` 是读） |
| web `/mcp` 页 | 工具清单补一项 |

## 要建的

1. **迁移**：两个 model + migration 目录 + 跑 `scripts/append-rls.py`（表名要加进 `TENANT_TABLES`）。
2. **domain**：`recordAgentReport(...)`——脱敏、截断、算指纹、查重、写两张表、返回上面的形状。
3. **contracts + mcp-remote**：三个工具的 schema 与描述（`report_session` 写明报什么/不报什么；
   两个维护工具写明只对平台侧开放）、`define` 注册、审计。注意 `REMOTE_MCP_TOOL_SCOPES` 里
   `report_session` **不进表**（谁都能调），两个维护工具要有明确的门（先看现有平台侧工具怎么卡的）。
4. **api**：报告读与 triage 的 REST 入口（MCP 工具背后是同一套 domain 函数），
   以及（次要）组织内的只读页面。
5. **测试**：unit（脱敏、截断、指纹稳定性、查重计数）、integration（真实调一次工具 → 库里能读到 → 页面接口返回）、
   check 脚本（真实 MCP 调一遍，含"带证据的上报"与"没有问题时只报总结"两种）。
6. **文档与计数、部署**。

## 留给 builder 的

- 限流的具体实现与数字（照 MCP 现有做法）。
- 页面细节：分组、筛选、状态切换的交互。
- 证据字段是存 Json 原样还是存规范化后的字符串（建议原样，页面自己格式化）。
- 是否要把"平台已修"写回某处给未来的 Agent 看——本期不做，但表结构可以留出字段。
