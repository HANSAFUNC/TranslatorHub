# REST API 参考

统一前缀 `/api/v1`。所有响应使用统一信封：

```json
{ "success": true, "data": { } }
{ "success": false, "error": { "code": "SYNC_PLAN_EXPIRED", "message": "…", "details": {}, "requestId": "…" } }
```

认证：`Authorization: Bearer <session-jwt | lh_api_…>`。**`lh_mcp_…` Token 不能调用 REST API**——它只能通过
MCP 服务（`/mcp`）交互，直接调 REST 会得到 403 `POLICY_VIOLATION`；CLI/集成请签发 API Token（`lh_api_…`）
或使用登录会话。
浏览器会话同时下发 `localehub_session` HttpOnly Cookie。每个请求都会带 `x-request-id`
（可由客户端提供）。

## 1. 健康与系统

| Method | Path             | 说明                                              |
| ------ | ---------------- | ------------------------------------------------- |
| GET    | `/health`        | 健康检查（含数据库探测）                          |
| GET    | `/health/ready`  | 就绪检查                                          |
| GET    | `/system/queues` | BullMQ 队列深度                                   |
| GET    | `/mcp/tools`     | Remote MCP 工具清单与 JSON Schema（公开）          |

## 2. 认证与组织

| Method | Path                        | 权限                   | 说明                                         |
| ------ | --------------------------- | ---------------------- | -------------------------------------------- |
| POST   | `/auth/register`            | 公开（仅实例无用户时） | 创建首个管理员与组织                         |
| POST   | `/auth/login`               | 公开                   | 返回 token 与组织列表                        |
| GET    | `/auth/me`                  | 登录                   | 当前用户、角色、组织                         |
| POST   | `/auth/switch-organization` | 登录                   | 切换组织并重签 token                         |
| POST   | `/auth/logout`              | 登录                   | 清除会话 Cookie 与 CSRF Cookie               |
| GET    | `/organization`             | 成员                   | 当前组织及其安全策略                         |
| PATCH  | `/organization/settings`    | ORG_OWNER / ORG_ADMIN  | 修改组织安全策略（当前为 `allowDraftApply`） |
| GET    | `/organization/audit`       | ORG_OWNER / ORG_ADMIN  | 组织审计日志（`?action=member.` 前缀筛选、`?actorType=mcp` 只看 Agent） |
| PATCH  | `/auth/password`            | 登录（非 MCP Token）   | 修改**自己**的密码（需提供当前密码）         |
| GET    | `/organization/overview`    | 成员                   | 组织级统计                                   |

### 2.0 组织成员

平台**不开放自助注册**（`/auth/register` 仅在实例没有任何用户时可用，用于首次引导），也没有邀请
邮件：账号由组织管理员直接创建，再把邮箱与初始密码通过安全渠道交给本人。

| Method | Path                                                | 权限                                   | 说明                                 |
| ------ | --------------------------------------------------- | -------------------------------------- | ------------------------------------ |
| GET    | `/organization/members`                             | ORG_OWNER / ORG_ADMIN，或任一项目的 PM | 成员列表，含各人的项目角色           |
| POST   | `/organization/members`                             | ORG_OWNER / ORG_ADMIN                  | 创建账号或把已有账号挂到本组织       |
| PATCH  | `/organization/members/:userId`                     | ORG_OWNER / ORG_ADMIN                  | 修改组织角色                         |
| DELETE | `/organization/members/:userId`                     | ORG_OWNER / ORG_ADMIN                  | 移出组织（同时删除其项目角色）       |
| POST   | `/organization/members/:userId/password`            | ORG_OWNER / ORG_ADMIN                  | 重置密码（无邮件通道，由管理员转达） |
| PUT    | `/organization/members/:userId/projects/:projectId` | 该项目 PROJECT_MANAGER 及以上          | 设置项目角色与 `localeScope`         |
| DELETE | `/organization/members/:userId/projects/:projectId` | 该项目 PROJECT_MANAGER 及以上          | 移除项目角色                         |

五条硬规则（都有测试，见 `packages/permissions/src/__tests__/membership.test.ts`）：

1. **不能授予高于自己的组织角色**——否则 ORG_ADMIN 可以造一个 ORG_OWNER，层级形同虚设；
2. **不能修改高于自己的成员**——否则 ORG_ADMIN 可以把任命自己的所有者降级；
3. **不能动自己的组织角色或把自己移出**，且**必须留下至少一个 ORG_OWNER**——否则组织再也没人能管成员；
4. **MCP Token 不能管理成员**——与「Token 不能签发 Token」同理，泄露的令牌不得自行扩权；
5. **`POST` 不会修改已有账号的密码**。邮箱已注册时只挂组织成员关系。「按邮箱添加」若顺带写入密码，
   任何组织管理员都能用自选密码接管平台上的任意账号。

`role` 只会用于创建新账号；`PATCH` 的角色改动**不会**追溯已签发的会话 Token（角色在 Token 里），
被改角色的人需要重新登录——这是有意的，避免一个已发出的凭据被静默提权。

**暂停 vs 移出**：暂停保留成员关系、项目角色与审计记录，只是让该账号持有的**所有**凭据立即失效
（会话与 MCP Token 都在 `AuthGuard` 里逐个请求检查）；移出则删除成员关系与项目角色。要临时切断某人
访问用暂停，要彻底移除用移出。

**登录时的组织选择**：`POST /auth/login` 接受可选 `organizationId`。不传时进入**上次使用的组织**
（而不是之前那样取 `memberships[0]`，即数据库返回顺序）；传了但账号不属于该组织会返回 403，而不是
静默换成另一个组织——那会让人在没要求的租户里操作。响应始终带上 `organizations` 列表，UI 据此提供切换。

### 2.1 两种凭据

| 凭据         | 使用者                    | 传递方式                                                               | 附加要求                                                                      |
| ------------ | ------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 会话 Cookie  | 浏览器（Web 后台）        | `localehub_session`，HttpOnly + SameSite=Lax，`credentials: 'include'` | 写请求必须带 `X-CSRF-Token`，其值等于可读的 `localehub_csrf` Cookie（双提交） |
| Bearer Token | CLI、集成脚本 | `Authorization: Bearer <lh_api_… \| 会话 JWT>`（`lh_mcp_…` 只用于 `/mcp`） | 无（凭据由调用方主动附加）                                                    |

浏览器不再把任何凭据放进 `localStorage`。Cookie 凭据是浏览器自动附带的，因此写请求（POST / PUT /
PATCH / DELETE）额外做两层校验：`Origin`/`Referer` 必须属于本部署（`CORS_ORIGINS`，未配置时默认
`http://localhost:3000`；另加 API 自身 origin），且双提交 Token 必须匹配。允许列表与 CORS 中间件
取自同一处配置，避免两者判断不一致。Bearer 请求只受 Origin 校验约束，没有 Origin 的调用方（curl、
MCP 客户端）不受影响。

生产环境（`NODE_ENV=production`）下纯 HTTP 携带凭据会被拒绝（`INSECURE_TRANSPORT`）；健康检查等
public 路由不受影响，负载均衡仍可探测。

## 3. 项目

| Method   | Path                                                    | 最低角色                   |
| -------- | ------------------------------------------------------- | -------------------------- |
| GET      | `/projects`                                             | READONLY（按创建时间倒序，响应含 `createdAt` 与调用者的有效角色 `role`） |
| POST     | `/projects`                                             | ORG 成员                   |
| GET      | `/projects/:projectId`                                  | READONLY（响应含调用者的有效角色 `role`） |
| PATCH    | `/projects/:projectId`                                  | PROJECT_MANAGER            |
| DELETE   | `/projects/:projectId?confirmName=<项目名>`              | PROJECT_MANAGER            |
| GET      | `/projects/:projectId/dashboard`                        | READONLY                   |
| GET/POST | `/projects/:projectId/locales`                          | READONLY / PROJECT_MANAGER |
| DELETE   | `/projects/:projectId/locales/:code`                    | PROJECT_MANAGER            |
| GET/POST | `/projects/:projectId/members`                          | READONLY / PROJECT_MANAGER |
| GET/POST | `/projects/:projectId/platforms`                        | READONLY / PROJECT_MANAGER |
| DELETE   | `/projects/:projectId/platforms/:platform`              | PROJECT_MANAGER            |
| GET      | `/projects/:projectId/keys`                             | READONLY                   |
| GET      | `/projects/:projectId/export?locale=&format=&platform=` | READONLY                   |
| GET      | `/projects/:projectId/audit`                            | PROJECT_MANAGER            |

## 4. 翻译

| Method | Path                                                                                            | 最低角色   | 说明                                               |
| ------ | ----------------------------------------------------------------------------------------------- | ---------- | -------------------------------------------------- |
| GET    | `/projects/:projectId/translations?locale=&status=&platform=&namespace=&search=&cursor=&limit=` | READONLY   | cursor 分页，响应含 `total`；**带 `locale` 时列表以 Key 为单位**（还没有译文的 Key 也在，`entryId: null`、`status: UNTRANSLATED`），并返回该语言缺多少条的 `missing`；不带 `locale` 时仍是全部条目 |
| GET    | `/projects/:projectId/translations/:entryId`                                                    | READONLY   | 含源文版本、译文版本、QA 问题                      |
| GET    | `/projects/:projectId/translations/:entryId/versions`                                           | READONLY   | 版本历史                                           |
| GET    | `/projects/:projectId/translations/stale`                                                       | READONLY   | 过期译文                                           |
| GET    | `/projects/:projectId/translations/by-key?key=&locale=`                                         | READONLY   | 按 Key+Locale 精确查询                             |
| POST   | `/projects/:projectId/translations/:entryId/draft`                                              | TRANSLATOR | 保存草稿（新版本，支持 `expectedRevision` 乐观锁） |
| POST   | `/projects/:projectId/translations/draft-by-key`                                                | TRANSLATOR | 按 Key 保存草稿：该语言还没有条目时**创建**它；判据、占位符校验、DRAFT 状态与按条目保存一致 |
| POST   | `/projects/:projectId/translations/submit`                                                      | TRANSLATOR | 提交审核                                           |
| POST   | `/projects/:projectId/translations/review`                                                      | REVIEWER   | `APPROVE` / `REJECT` / `REQUEST_CHANGES`           |
| GET    | `/projects/:projectId/reviews/queue`                                                            | READONLY   | 审核队列                                           |

保存草稿会校验占位符一致性，不一致返回 `PLACEHOLDER_MISMATCH`。
批准 `STALE` 译文返回 `STALE_TRANSLATION`。

**项目配置只允许人改。** 上表里所有会改变已有项目配置的写操作（`PATCH /projects/:id`、语言/端的增删、
`DELETE /projects/:id`）对 MCP Token 一律返回 **403 `POLICY_VIOLATION`**——即使这个 Token 由项目管理员签发、
角色检查本来会通过。Agent 读配置、在配置内工作。导入（`/sync/scans`、MCP `import_translations`）也不会
替 Agent 新增语言或端：项目没配置的会先拒绝，人通过 UI/CLI 导入时仍按仓库自动扩充。`POST /projects`（新建）
不受影响。

**删除项目**（`DELETE /projects/:projectId`）需要 `confirmName` 与项目名完全一致：缺参数返回 422 并
说明要传什么，名字不符同样 422。这个项目下的 Key、译文、UI 页面与同步记录会级联删除，**没有撤销**；
仓库里的语言文件不受影响。`GET /projects` 与 `GET /projects/:projectId` 的 `role` 字段是调用者的**有效
角色**（组织角色与项目角色中更高的那个，与服务端守卫同一套排序，见 `@localehub/contracts/roles` 的
`ROLE_WEIGHT`），**项目列表**与**项目设置页**据此决定是否显示删除入口——不会出现「按钮点了被拒」或
「有权限却看不到按钮」。

### 4.1 UI 页面

UI 页面是「这个 Key 的文字在界面上出现在哪」：一张 SVG/PNG/JPEG，加每个 Key 的一个矩形标记。
翻译编辑器用它在译文旁边显示界面，点标记跳到条目、点条目点亮标记。

| Method | Path                                          | 权限                     | 说明                                                       |
| ------ | --------------------------------------------- | ------------------------ | ---------------------------------------------------------- |
| GET    | `/projects/:projectId/mockups`                | READONLY                 | 屏幕列表（不含图片字节）；`?key=&namespace=` 时每行附 `containsKey` |
| GET    | `/projects/:projectId/mockups/:mockupId`      | READONLY                 | 标记（含源文与 `?locale=` 的译文），按阅读顺序排序          |
| GET    | `/projects/:projectId/mockups/:mockupId/image`| READONLY                 | 图片字节（非 JSON 信封）；带 ETag，可 304                  |
| GET    | `/projects/:projectId/mockups/:mockupId/document` | READONLY             | 整页复刻的页面本身（`text/html`，`?frame=` 选状态）；带 ETag 与 `sandbox allow-same-origin` 的 CSP |
| POST   | `/projects/:projectId/mockups`                | DEVELOPER + `sync.push`  | 上传/替换屏幕（五种输入选一：整页 `document`、片段 `html`、`ui` 平台绘制、`frames` 多状态、`imageBase64` + `markers`） |
| DELETE | `/projects/:projectId/mockups/:mockupId`      | DEVELOPER + `sync.push`  | 删除屏幕（标记随外键级联）                                 |

上传有五种输入（`document` / `html` / `ui` / `frames` / `imageBase64`），**只能传一种**（`frames` 与另外四种互斥）：

- **`frames`**：一个屏幕的多个状态，各占一帧排在同一张画布上（`[{title, html|ui}]`，最多 8 帧）。平台横向排开、
  每帧上方写状态名，`markers[].frame` 记住每条文案落在哪一帧，`components` 给出组件的编号清单
  （节点上的 `component`，或 HTML 里的类名 / `data-component`；组件内部的文案继承该组件）。
- **`imageBase64` + `markers`**：调用方自己画的图，以及每个 Key 在图上的位置。
- **`html`**：页面源码（HTML 或 JSX/TSX）。平台用 CLI 读仓库时同一个扫描器解析出元素树，再走下面 `ui` 那条路：
  排版、绘制、算坐标。颜色与组件外观读自 class（含 Tailwind 全套调色板）、inline style 与 `<style>` 规则。
  **只解析**：不渲染、不执行脚本、不联网取资源，`<script>`/注释里的文字不会被当成文案。元素上的
  `data-key` / `data-i18n-key` 指定 key，否则以文案本身为 key；`namespace` 字段整棵树继承。
- **`document`**（整页复刻，还原度最高）：页面的完整 HTML。平台**不重画**：原文存下来，编辑器在沙箱里照着渲染，
  所以配色、圆角、字体、图片、背景全是页面自己的。传给整页的 `html`（带 `<!doctype html>` 或 `<html>`）与 `document` 等价，
  返回值里 `kind` 为 `document`、`imagePath` 指向 `/document`。两条硬规则：**素材要跟页面上来**（本地文件内联成
  `data:` URI，或写成能公开访问的 `https` 地址——平台自己从不联网取资源），**脚本不会执行**（沙箱里没有
  `allow-scripts`），所以由接口填的数据不出现，这就是「动态数据除外」。标记来自元素上的 `data-key` /
  `data-i18n-key`：坐标由看图的浏览器实测，接口里存的坐标是 0（表示「等浏览器量」）。
- **`ui`**：界面的结构描述（元素树）。平台据此排版、绘制 SVG，并**自己算出每个标记**——图片与坐标
  出自同一次排版，所以不可能互相矛盾。坐标、图片大小这些容易传错的东西都不再需要调用方提供。
  `ui.root` 的 `namespace` 会被整棵树继承；节点上的 `text` 是默认 key，可用 `key` 覆盖；
  节点可带 `style`（颜色/圆角/字号字重/间距/阴影/对齐）。两层上限：嵌套 24 层、每个屏幕 600 个元素。

`ui` 也是「从页面源码生成 UI 页面」的落点：`localehub mockup --page <file>` 读本地页面的 JSX/HTML，
生成这份描述并（加 `--confirm` 时）上传；`--page` 指到一整页 `.html` 时改走 `document`（并把本地素材内联进去），
`--document` 可以强制。两个入口共用 `resolveMockupInput`，所以「两个都传」或「都没传」在两边得到同一句话。

上传的校验与 MCP 的 `upload_screen_mockup` 完全同一份实现（`@localehub/domain`）：坐标是
相对图片的比例（0~1）而不是像素，格式由字节判断而不是 `mime_type`，SVG 内的
`<script>` / 事件属性 / `<foreignObject>` 会被拒绝并说明原因。图片以 `image/svg+xml` 返回时
带 `Content-Security-Policy: … sandbox` 与 `X-Content-Type-Options: nosniff`。

指向平台尚未导入的 Key 的标记会照常保存并在响应里列为 `markers.unmatched` —— UI 页面通常画在导入
之前，编辑器把它显示为「平台没有这个 Key」，而不是假装那处不存在。

**上传必须明确控件分类。** 文档（`document` / `html` 整页 / `frames`）里每个带 `data-key` 的元素都要在自身或它的
`data-component` 容器上写 `data-control="…"`（`button` / `title` / `input` / `label` / `hint` / `nav` / `tabs` /
`listItem` / `badge` / `other`）；`imageBase64` 的每条 `markers[]` 必填 `category`（同一枚举）。缺了会被拒（422，
消息里点名哪些元素、列出取值）。平台不再为上传的内容推断分类（存量屏幕保留上传时/回填的分类）。

上传时还可以带 **`expect_no_images: true`**：这一屏确实没有任何图片/图标时，报告不再报 `NO_PICTURES`。
这个 finding 本来抓的是「素材没跟上来」，但一个只有文字和圆角的弹窗本来就该没有图——它的 advice 一直写着
「如果确实没有图可以忽略」，而**忽略不掉的 finding 会让 `clean` 永远为 false**，调用端就没法拿「没有 findings」
当交付判据。声明**跟着屏幕存下来**（整页的报告每次读取都重算，只活一次请求的话下一次读它又会回来），
并且**只能消除 `NO_PICTURES`**：`ASSETS_NOT_INLINED`、`REMOTE_ASSETS`、`DRAWN_SHAPES` 照报——那些是「图没上来」，
不是「本来没有图」。

**返回值在统一信封里**：上传接口返回 `{ "success": true, "data": { "mockupId", "name", "markers", "report", "imagePath", … } }`，
`markers` / `report` 都在 `data` 下面。照顶层读 `resp["report"]` 不会报错，只会每屏都拿到空——现场有一批脚本
就是这样把 236 屏全记成 `findings: []`。MCP 的 `upload_screen_mockup` 没有这一层。

同类的两个声明：`expect_no_contrast: true`（颜色与工程一致、低对比度就是设计值）与 `expect_short_page: true`
（这一页本来就比画框短，等价于页面根元素上的 `data-sparse="1"`；`FRAME_UNDERFILLED` 是 info，本来就不挡 `clean`）。

`GET /projects/:projectId/mockups?include=unmatched` 在每行上多加两个字段：`unmatchedKeys`（这个屏幕有多少个标记
指向项目里没有的 key）与 `findings`（上传时那份报告的 code）。不加参数时列表还是原来的形状——列表不该顺手变成报告。

整页复刻的响应里，`report` 读的是**那一页自己**（不是画出来的图）：`stats.keys` 是标记命中的 key 数、
`inlineAssets`/`remoteAssets`/`localAssets` 是素材去向、`scripts` 是脚本数、`pictures` 是页面**带来**的图
（`<img>`／`background-image`／SVG `<image>`）、`shapes` 是调用方**画**的行内 `<svg>`，findings 包括 `NO_KEYS`、
`ASSETS_NOT_INLINED`、`NO_STYLE`、`REMOTE_ASSETS`、`SCRIPTS_NOT_RUN`、`NO_PICTURES`、`DRAWN_SHAPES`。
`pictures` 与 `shapes` 分开数是有意的：合成一个数时，一页零素材、全靠手画形状的线框图会被报成「有图，没问题」
（`DRAWN_SHAPES` 就是这条），而「这屏的图到底到了没有」正是译者看着线框图要问的那个问题。

响应里的 `report` 是**平台看过自己画出来的那张图之后**的结论，不是对入参的复述：`stats` 给出图上真实的
数量（`pictures` / `placeholders` / `sourceColours` / `frames` / `markers` / `missingKeys` / `components`），
`findings` 逐条列出看图才看得出来的问题，每条都带 `advice`（指名要改哪个字段或用哪条命令）。
这些失败本来都是静默的——上传照样成功，只是图上看不出是哪个页面——所以这是调用端唯一的反馈回路。
`clean: true` 表示没话说。详情接口同样返回它；**整页的报告按读重算**（规则改了，所有已上传的行立刻跟上，
不再只影响下一次上传），重画那条路用存下来的那份。判定写在 `@localehub/contracts` 的 `analyzeSketch` / `analyzeDocument`，与 MCP、与 CLI 的 `localehub mockup check` 是同一份。

几个字段的口径（调用端问过）：`stats.frames` 是**收到的帧数**（含没有标记的帧），`stats.framesWithMarkers` 是
其中带标记的帧数——两个都报，因为「帧到齐了吗」和「有几帧能点」是两个问题。`stats.components` 是**组件名的个数**，
`legend[].count` 是**实例数**（同一个组件名出现 20 次：components 记 1、count 记 20）。
**控件分类**：详情接口的每条标记带 `category`（`button`/`title`/`input`/`label`/`hint`/`nav`/`tabs`/`listItem`/`badge`/`other`，上传时从标签、组件名、class、形状推断；文档里写 `data-control="…"` 或标记上给 `category` 可指定）。MCP 的 `get_screen_mockup` 另按分类分组返回 `categories`；AI 翻译的 `categories` 过滤按它选 Key。

`MISSING_KEYS` 除 `count` 外还带 `keys: string[]`（去重后的 key 名），调用端不用再逐条试探。
**标记的 key 原样读，不裁剪**：`data-key="如需变更学习设备，点击 "` 尾部的空格是 key 的一部分，
和字符串表里那一行必须一字不差；`&#10;` 不会被解码，key 里有换行就在属性里写**真换行**。


`?:projectId` 必须属于调用方所在组织：不属于或不存在一律 404（不会写入任何行；`(project_id,
platform, name)` 的唯一索引不按租户隔离，放行会让他人永久占住一个屏幕名）。上传的 JSON 请求体在这一条
路由上放宽到 4 MB（其余路由仍是默认的 100 kB），超限返回 413 而不是 500。

`containsKey` 按 `(namespace, key)` 匹配 —— namespace 是 Key 身份的一部分，只按名字会为「同名的另一个
namespace」回答 yes。详情接口的 `?locale=` 会先规范化（与写入侧一致），归档的 Key（`archivedAt` 非空）
不计为匹配；图片的 304 同样带 `ETag` 与 `Cache-Control: private, no-cache`。

## 5. 同步（核心）

| Method   | Path                                                                         | Scope               | 说明                                         |
| -------- | ---------------------------------------------------------------------------- | ------------------- | -------------------------------------------- |
| POST     | `/sync/scans`                                                                | `repository.scan`   | 上传扫描批次（文件 + 规范化条目）            |
| POST     | `/sync/preview`                                                              | `sync.preview`      | 创建三方同步预览计划                         |
| POST     | `/sync/push`                                                                 | `sync.push`         | 提交本地变更（`confirmed: true`）            |
| POST     | `/sync/apply-reports`                                                        | `translation.apply` | 上报本地回写结果                             |
| GET      | `/sync/sessions/:id` / `:id/items`                                           | —                   | 同步会话详情                                 |
| GET      | `/sync/recent-sessions`                                                      | —                   | 组织级最近会话                               |
| GET      | `/sync/conflicts?projectId=&status=&locale=`                                 | —                   | 冲突列表                                     |
| GET      | `/sync/conflicts/:id`                                                        | —                   | 冲突详情                                     |
| POST     | `/sync/conflicts/:id/resolve`                                                | —                   | 解决冲突                                     |
| GET      | `/projects/:projectId/sync/status`                                           | —                   | 仓库连接、心跳、映射、基线数、待拉取、冲突数 |
| GET      | `/projects/:projectId/sync/sessions`                                         | —                   | 项目同步历史                                 |
| GET      | `/projects/:projectId/sync/baseline?connection_id=&since_revision=&locales=` | —                   | 基线                                         |
| GET      | `/projects/:projectId/sync/changes?locale=&status=&since_revision=&limit=`   | —                   | 平台变更（增量）                             |
| POST     | `/projects/:projectId/sync/validate`                                         | —                   | 发布/同步前校验                              |
| GET      | `/projects/:projectId/events?since_revision=`                                | —                   | 项目事件日志                                 |
| GET/POST | `/projects/:projectId/repository-connections`                                | PROJECT_MANAGER     | 仓库连接                                     |

### 5.0 扫描批次里 platform 落在哪里

`POST /sync/scans` 的 platform 有两个位置，解析顺序是 `entries[].platform` → `files[fileId].platform`
→ `web`，`files[].platform` 是通常要填的那个（每条 key 的端就是它所属文件的端）。这一条曾经不成立：
条目上的 platform 会被 schema 丢掉，于是**任何调用方填的端都到不了 key 的身份上**，库里所有 key 都是
`web`。已修，存量数据已按扫描记录回填（`scripts/backfill-key-platform.mjs`，见 `docs/STATUS.md` §1.39）。

### 5.1 创建预览

```http
POST /api/v1/sync/preview
Authorization: Bearer lh_mcp_...
Idempotency-Key: preview-repo-a1b2c3
Content-Type: application/json

{
  "projectId": "project_uuid",
  "repositoryConnectionId": "conn_uuid",
  "scanId": "scan_uuid",
  "direction": "bidirectional",
  "includeDeletes": false,
  "includeDrafts": false
}
```

响应：`syncPlanId`、`planHash`、`expiresAt`、`sessionId`、`summary`、`plan.items[]`、`conflicts`。

### 5.2 推送

```http
POST /api/v1/sync/push
Idempotency-Key: repo-commit-a1b2-plan-xyz

{ "syncPlanId": "plan_uuid", "planHash": "sha256:…", "confirmed": true,
  "client": { "name": "localehub-cli", "version": "0.1.0", "gitBranch": "feature/l10n", "gitCommit": "a1b2c3d4" } }
```

服务端会重新校验计划哈希、过期时间、`baseRevision == 当前 project.revision`，
并**重新应用变更**（不信任客户端明细）。同一计划重复提交返回幂等重放结果。

## 6. 质量与 AI

| Method | Path                                | 说明                          |
| ------ | ----------------------------------- | ----------------------------- |
| GET    | `/projects/:projectId/qa/rules`     | 内置规则清单                  |
| POST   | `/projects/:projectId/qa/run`       | 同步运行规则引擎              |
| POST   | `/projects/:projectId/qa/run-async` | 投递 BullMQ 异步运行          |
| GET    | `/projects/:projectId/qa/issues`    | 问题列表                      |
| GET    | `/projects/:projectId/qa/report`    | 按规则/语言聚合报告           |
| GET    | `/projects/:projectId/ai/models`    | 可选模型列表：`{ models: [{ provider, model, name }], defaultModel: { provider, model } \| null }`；合并 pi 可用目录与当前模型网关的 `/models`（8s 超时、失败时回退到环境模型） |
| POST   | `/projects/:projectId/ai/translate` | AI 生成草稿：`entryIds` **或** `keys`（还没有条目的字符串）+ `style`（`default`/`concise`/`playful`/`formal`/`custom:<说明>`）+ `options`（3–5，默认 3）。`writeDrafts: false` 只返回候选 `results[].options`；`writeDrafts: true` 把第一条写成 DRAFT；再带 `chosen: "<候选>"` 则按它写、**不再调模型**。可带 `categories`（控件分类 id 数组）只翻出现在这些控件上的 Key；可带 `rules`（`[{ key, namespace?, rule }]`，每条 ≤500 字、最多 200 条）给指定 Key 附加上下文规则，规则进入该条提示词并回显在 `results[].conditions`（`For this string (key): …`）；可带 `batch: true` 把所有目标放进**一次模型调用**并返回 JSON 映射（每条仍保留自己的语言、规则、记忆与术语），`results[]` 增加 `namespace` |
| POST   | `/projects/:projectId/ai/translate-missing` | 一键增量翻译：只翻这个语言里**没有条目或值为空**的 Key（选择在服务端做），每次最多 20 条，返回 `{ translated, failed, remaining }`；编辑器按批循环并显示进度。可带 `categories` 限定控件分类（`remaining` 也按该过滤计） |
| POST   | `/projects/:projectId/ai/review`    | AI 审核建议（只读，advisory） |
| GET    | `/projects/:projectId/materials` | 素材列表（不含图片字节）：`{ id, projectId, name, mimeType, byteSize, contentHash, sourceLocale, targetLocales, segments, provider, recognizedAt, translatedAt, createdAt, updatedAt, imagePath }`；`segments` 为 `[{ zh, en, translations }]`，未识别为 `null` |
| POST   | `/projects/:projectId/materials` | 上传图片素材：`{ name, imageBase64 }`（PNG / JPEG / WebP，≤4 MB，支持 data URL）；图片字节与元数据持久化到 `material_assets`，初始 `segments: null` |
| POST   | `/projects/:projectId/materials/:materialId/recognize` | 第一步识别：一次视觉模型调用把图片文字识别为可编辑的中英文基准 `segments: [{ zh, en }]`（复用术语库），保存 `recognizedAt` 并清空其他语言译文；不进入审核 |
| PATCH  | `/projects/:projectId/materials/:materialId/segments` | 编辑中英文基准：`{ segments: [{ zh, en }] }`；保存后清空其他语言译文与 `translatedAt`，需要重新点翻译 |
| POST   | `/projects/:projectId/materials/:materialId/translate` | 第二步翻译：以已保存/编辑后的中英文为基准，一次文本模型调用翻译成项目中文/英文以外的目标语言（可选 `targetLocales`），结果写回 `segments[].translations` / `translatedAt` |
| GET    | `/projects/:projectId/materials/:materialId/image` | 读取素材图片字节（`content-type` 为 PNG / JPEG / WebP） |
| DELETE | `/projects/:projectId/materials/:materialId` | 删除素材 |

**AI 翻译配置**：`PATCH /projects/:projectId` 的 `aiPolicy.categoryConditions` 是按控件分类设置的固定 AI 翻译条件
（`{ button?: string, title?: string, … }`，每类最多 200 字，空白折叠、空串丢弃；未知分类或超长 → 422；传 `aiPolicy: null` 清空）。
`POST /ai/translate`、`POST /ai/translate-missing` 以及 MCP `translate_entries` 都会把 Key 所在控件分类对应的条件带进
模型提示词，结果 `results[].conditions` 回显实际带上的条件（`For button (按钮) controls: …`）。这是项目配置，
MCP Token 不能修改（`PATCH /projects/:id` 拒绝非用户身份）。
`aiPolicy.userPrompt`（可选，≤8000 字，必须包含 `{{text}}` 占位符）可覆盖项目级 user 提示词模板；支持变量 `{{sourceLocale}}`、`{{targetLocale}}`、`{{text}}`、`{{glossary}}`、`{{memory}}`、`{{bilingual}}`、`{{conditions}}`、`{{style}}`、`{{count}}`，用于所有 AI 翻译（单条与 `batch: true` 队列均生效）。
对中文/英文以外的目标语言，`POST /ai/translate`（含 `batch: true` 与 UI 页面 AI 翻译/待翻译队列）、`POST /ai/translate-missing` 以及 MCP `translate_entries` 会把同一 Key 的中文原文与英文译文作为「中英对照」基准写入提示词：来源语言为中文/英文时直接使用 source，另一语言取项目 zh / en 条目的最新非空值（缺一侧时不附加）；批量模式按条目携带 `chineseReference` / `englishReference`。
`aiPolicy` 还可带 `translationModel` / `reviewModel`（`{ provider, model }`，传 `null` 或缺省 = 跟随环境
`PI_PROVIDER` / `PI_MODEL`）：翻译模型用于 `POST /ai/translate`、`/ai/translate-missing` 与 MCP `translate_entries`，
审核模型用于 `POST /ai/review`；模型必须来自 `GET /projects/:projectId/ai/models` 的列表（`provider` 与当前环境
provider 相同时沿用 `PI_API_KEY` / `PI_BASE_URL` / `PI_API`，其他 provider 用其自己的凭据）。

### 6.1 导入导出格式

`GET /projects/:projectId/export` 的 `format` 接受**同步格式 + `csv` + `xlsx`**：

| format                                                                                             | 用途             | `content` 编码                                                   |
| -------------------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------- |
| `json` / `yaml` / `po` / `xliff` / `ios-strings` / `ios-stringsdict` / `xcstrings` / `android-xml` / `arb` | 仓库同步格式     | `utf8`（默认，内联文本）                                         |
| `csv`                                                                                              | 产品经理批量编辑 | `utf8`，带 BOM（Excel 否则按系统代码页读，非 ASCII 会乱码）      |
| `xlsx`                                                                                             | 产品经理批量编辑 | `base64` + `mimeType`（工作簿是 zip 压缩包，不能塞进 JSON 文本） |

`arb` 是 Flutter 的 `app_<locale>.arb`：JSON 加三条约定（`@@locale`、`@key` 元数据、复数/选择写成对象），
平台的规范值仍是 ICU 消息串，元数据里的 `description`/`placeholders` 会带进词条。写回只替换变化的值 token，
所以键序、缩进与 `@` 元数据逐字节保留。

两处刻意的不对称：

- **`formatIdSchema`（仓库映射可声明的格式）不含 `xlsx`**。工作簿是 zip，改一个单元格意味着重新生成
  整个档案，无法原地写回；允许它出现在 `.localehub/config.yaml` 里会造出一个永远 apply 不了的映射。
  导入导出走 `exportFormatSchema`，比它宽。
- **`csv` 可以原地补丁**（`applyPatch` 只替换变化的单元格，保留行尾、引号风格与列顺序），
  但同样只作为导入导出格式暴露，不在仓库映射的默认集合里。

列名不区分大小写并接受常见别名（`Key`/`键`、`Translation`/`译文`、`Language`、`Comment`/`注释`）。
**表头是必需的**：按位置解析的话，有人在表格里插一列就会把译文读进 key 列。

### 6.2 Webhook

| Method | Path                                    | 权限      | 说明                                       |
| ------ | --------------------------------------- | --------- | ------------------------------------------ |
| GET    | `/organization/webhooks`                | ORG_ADMIN | 端点列表（含各状态投递计数，**不含密钥**） |
| POST   | `/organization/webhooks`                | ORG_ADMIN | 创建；签名密钥只在此返回一次               |
| PATCH  | `/organization/webhooks/:id`            | ORG_ADMIN | 启用 / 停用、改事件过滤                    |
| DELETE | `/organization/webhooks/:id`            | ORG_ADMIN | 删除（投递记录随端点级联删除）             |
| GET    | `/organization/webhooks/:id/deliveries` | ORG_ADMIN | 投递历史                                   |

投递请求头：

```text
x-localehub-event: SYNC_PUSHED
x-localehub-event-id: evt_mwbs5gex_5thok4vk
x-localehub-signature: t=1794381056,v1=cd59e07d…
```

验签：`HMAC-SHA256(secret, "<t>.<原始请求体>")` 与 `v1` 比对；时间戳在被签名的字符串内，改 `t`
即失效。建议拒绝偏差超过 5 分钟的请求，并按 `x-localehub-event-id` 去重——投递是**至少一次**。

## 7. 术语、记忆、Token、Skill、发布

| Method   | Path                                             | 说明                                |
| -------- | ------------------------------------------------ | ----------------------------------- |
| GET/POST | `/projects/:projectId/glossary`                  | 术语库                              |
| GET      | `/projects/:projectId/translation-memory?query=&locale=&limit=` | 翻译记忆检索（已审核的原文→译文，原文/译文包含匹配，限本项目源语言，按采用次数排序） |
| POST     | `/projects/:projectId/translation-memory/:memoryId/use` | 采用一次翻译记忆：`usageCount + 1`（编辑器采用/AI 沿用记忆译文计入） |
| GET/POST | `/mcp-tokens`                                    | 列出 / 签发 Token（明文仅返回一次） |
| DELETE   | `/mcp-tokens/:id`                                | 撤销                                |
| GET      | `/mcp/token-info`                                | Token 自检（CLI 启动校验）          |
| GET      | `/mcp/scopes`                                    | Scope 清单                          |
| GET/POST | `/skills`                                        | Skill 注册表                        |
| GET/POST | `/projects/:projectId/releases`                  | 发布与快照                          |

## 8. 错误码

| Code                                                                                                                                       | HTTP    | 含义                       |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------- | -------------------------- |
| `UNAUTHENTICATED` / `INVALID_TOKEN` / `TOKEN_EXPIRED`                                                                                      | 401     | 凭据问题                   |
| `SCOPE_INSUFFICIENT`                                                                                                                       | 403     | MCP Token 缺少 scope       |
| `ROLE_INSUFFICIENT`                                                                                                                        | 403     | 角色不足                   |
| `PROJECT_ACCESS_DENIED` / `ORGANIZATION_ACCESS_DENIED`                                                                                     | 403     | 越权访问                   |
| `PATH_OUTSIDE_WORKSPACE` / `PATH_TRAVERSAL_REJECTED` / `SYMLINK_ESCAPE_REJECTED` / `PATH_DENIED` / `PATH_NOT_WRITABLE` / `PATH_NOT_MAPPED` | 403     | 本地路径安全               |
| `VALIDATION_ERROR`                                                                                                                         | 422     | 入参校验失败               |
| `PLACEHOLDER_MISMATCH` / `UNSUPPORTED_FORMAT` / `PARSE_ERROR`                                                                              | 422     | 内容与格式                 |
| `SYNC_PLAN_NOT_FOUND` / `SYNC_PLAN_EXPIRED` / `SYNC_PLAN_HASH_MISMATCH`                                                                    | 404/409 | 计划失效，需重新预览       |
| `REVISION_MISMATCH`                                                                                                                        | 409     | 平台已被他人修改           |
| `SYNC_CONFLICT` / `CONFLICT_ALREADY_RESOLVED`                                                                                              | 409     | 冲突                       |
| `APPLY_REJECTED_STALE_PREVIEW` / `LOCAL_FILE_CHANGED_AFTER_PREVIEW`                                                                        | 409     | 预览后本地已变化           |
| `STALE_TRANSLATION`                                                                                                                        | 409     | 译文过期，不能批准/回写    |
| `IDEMPOTENCY_KEY_REUSED`                                                                                                                   | 409     | 幂等键复用                 |
| `NOT_FOUND`                                                                                                                                | 404     | 资源不存在                 |
| `INTERNAL_ERROR`                                                                                                                           | 500     | 未预期错误（细节仅进日志） |

## 9. 约定

- 分页使用 cursor；批量接口限制单次数量上限。
- 写接口支持 `Idempotency-Key`。
- **限流**：所有端点都限流。已认证请求按 actor 计数（MCP Token 与同一用户的浏览器会话各自独立），
  凭据提交端点按（IP, 账号）计数并叠加一个更宽松的 IP 总量桶。每个响应带
  `X-RateLimit-Limit` / `X-RateLimit-Remaining` / `X-RateLimit-Reset`，超限返回 429 +
  `Retry-After` + 错误码 `RATE_LIMITED`。计数存于 Redis（多副本共享），Redis 不可用时退化为单进程计数
  并打日志。
- 内容更新支持 `expectedRevision` / `expectedContentHash` 乐观锁。
- 大文件使用预签名 URL（当前版本的导入导出走 JSON 响应，尚未接入对象存储）。
- OpenAPI：见 §10。

## 10. OpenAPI 3.1

**文档是生成的，不是手写的。**

| 获取方式     | 地址                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------- |
| 运行中的实例 | `GET /api/v1/openapi.json`（public，无需凭据——客户端在读它之前还没有凭据）                |
| 仓库内       | [`docs/openapi.json`](./openapi.json)，由 `pnpm --filter @localehub/api openapi` 重新生成 |

它由 `apps/api/src/openapi/document.ts` 从**代码本身**装配，不重复声明任何东西：

- 路径与方法取自 `PATH_METADATA` / `METHOD_METADATA`；
- `@Public()` / `@RequireRole` / `@RequireScopes` 取自它们的 `SetMetadata` 键——**和 `AuthGuard`
  在请求时读的是同一份值**，所以文档写的权限不可能与真正生效的不同；
- 请求体与查询 schema 取自路由参数上的 pipe 实例，也就是**真正做校验的那个** `ZodValidationPipe`。

每个操作带 `x-localehub-auth`：

```json
{ "public": false, "role": "PROJECT_MANAGER", "scopes": [], "enforcedBy": "guard" }
```

`enforcedBy` 有三种取值，因为鉴权不一定在 guard 里：

- `guard` —— `@RequireRole` / `@RequireScopes` 在路由上生效；
- `service` —— 规则写在 handler 或 service 里（如成员管理、`POST /projects`），由 `@ApiAuth`
  注解记录，**注解本身不强制任何东西**；
- `authentication` —— 只要求有效凭据，范围由组织成员关系与 RLS 决定。

**已知边界**：响应体形状在这个代码库里没有声明（service 直接返回对象字面量），所以文档只描述信封
`{success, data, error}` 并把 `data` 留空，而不是编一个没有任何东西校验的形状。这是实际限制，写在
这里而不是糊过去。

一致性由 `apps/api/src/__tests__/openapi.test.ts` 用**独立机制**守住（解析 controller 源码 +
读 `app.module.ts` 注册表，而非复用生成器走过的元数据）：路由集合双向比对、controller 覆盖、
已提交的 `docs/openapi.json` 逐字节比对、以及「手写 api-client 调用的每个端点都在文档里」。
这些断言都做过变异验证——故意漏掉一个 controller 或改坏一条客户端路径，测试会红。

MCP 工具 schema 同样由代码生成，见 `GET /api/v1/mcp/tools`。
