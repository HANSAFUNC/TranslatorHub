# Agent 反馈回路 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agent 收尾时把"我遇到的 UI 问题与遗漏"连同原始输入和平台返回一起报回平台，平台按指纹归并存下来，让一个维护 Agent 读出来照着改。

**Architecture:** 三个 MCP 工具（`report_session` 谁都能调；`get_agent_reports` / `update_agent_report` 只对平台侧开），两张按组织走 RLS 的表，指纹做归并。写入前证据先按键名脱敏、再按值扫一遍密钥。跨组织读走 `TenantPrisma.withoutTenantScope`——它在生产里有 19 处调用点（本次这一处之前是 18 处，全在身份管线上：登录、令牌校验、用户查找，那时还没有组织上下文），**这是第一处读租户内容**的，所以管理员校验被做成一个可单测的入口函数，而不是散在各处的 if。

**Tech Stack:** TypeScript · NestJS（REST，本期只用到 domain 层）· Remote MCP（`@modelcontextprotocol/sdk` + express）· Prisma + PostgreSQL（RLS）· Redis（ioredis，已在 `apps/mcp-remote` 的依赖里）· zod · vitest

**Spec:** `docs/superpowers/specs/2026-11-24-agent-feedback-design.md`

## Global Constraints

- **术语**：产品里一律叫 **UI 页面**，不再出现"界面草图"。
- **`report_session` 不加 scope**：任何已认证的 MCP token 都能调（`REMOTE_MCP_TOOL_SCOPES` 里**不登记**它）。两个维护工具不加 scope，立在 `actor.isPlatformAdmin` 上（照 `apps/api/src/modules/misc/platform.controller.ts:370` 的 `/system/queues`）。
- **租户隔离**：两张新表必须有 `organization_id`，名字要加进 `scripts/append-rls.py` 的 `TENANT_TABLES`，并在同一支迁移里生成 `tenant_isolation` 策略。
- **上限**（zod 与描述里都要写）：一次 ≤ 20 条问题；`summary` ≤ 2000 字；`title` ≤ 200；`detail` ≤ 2000；`tool` ≤ 120；`screen` ≤ 120；`error_code` ≤ 80。
- **证据**：每条问题的 `input` 与 `response` 各自序列化后 ≤ 4096 字节，**先脱敏再截断**；一条问题整体 ≤ 8192 字节。
- **脱敏两层**：先 `redactForAudit`（按键名，已有），再按值扫密钥（本计划新增）。审计那条老路不动。
- **限流**：`report_session` 每 token 每分钟 6 次，计数器放 Redis（MCP 是无状态多副本，进程内计数会把额度乘起来）；Redis 不可用时降级为进程内计数并 log（照 `apps/api/src/common/rate-limit.ts` 的取舍）。
- **工具计数**从 22 变 25（写 10 → 12），`docs/MCP.md`、`README.md`、`apps/web/src/app/mcp/page.tsx`、`scripts/check-mcp-tool-pages.mjs`、契约测试里都钉着。
- **页面本期不做**（设计里已降级为次要）：这一版交付的是回路本身——Agent 报、维护 Agent 读与 triage。谁都不需要点网页。
- 提交信息用仓库既有的 conventional 格式（中文描述），不带 attribution。

## Review Focus

设计文档只说软件要做到什么，没说它会遇到什么；下面是五类最可能咬人的输入/条件，每条都在所属任务里配了测试：

1. **Agent 把 token 贴进了自由文本**（`detail` 里、或上游错误信息里夹带的）——按值扫的那层必须命中；只按键名替换会把它原样存下来。
2. **证据超过 4 KB**——要落成"截断 + 标记"，不是拒收整份报告，也不是把 100 KB 原样塞进库。
3. **绑定了项目白名单的 token 报了别的项目**——`assertProjectBound` 必须挡住；`project_id` 是可选的，不填时不能因为"没绑定"而炸。
4. **同一次调用里两条一模一样的问题**——合并成一行、`occurrences: 2`；`seenBefore` 只数**本次之前**的行。
5. **非管理员调两个维护工具**——必须拒；RLS 旁路在 DB 层不限角色（任何连接都能 `set_config` 开它），所以代码里那道校验是唯一的东西，一旦漏检就是跨租户读。

---

### Task 1: 证据的脱敏与截断

**Files:**
- Create: `packages/domain/src/redact.ts`
- Create: `packages/domain/src/__tests__/redact.test.ts`
- Modify: `packages/domain/src/index.ts`（加 `export * from './redact';`）

**Interfaces:**
- Consumes: `redactForAudit(value: unknown): unknown`（`packages/domain/src/audit.ts`，已有）
- Produces:
  - `scanForSecrets(value: unknown): { value: unknown; redacted: boolean }`
  - `prepareEvidence(value: unknown, maxBytes?: number): { value: unknown; redacted: boolean; truncated: boolean }`

- [ ] **Step 1: Write the failing test**

`packages/domain/src/__tests__/redact.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { prepareEvidence, scanForSecrets } from '../redact';

describe('scanForSecrets', () => {
  it('replaces a credential that appears in free text, where no key name gives it away', () => {
    const { value, redacted } = scanForSecrets({
      detail: '我调用时带了 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk 才成功',
    });
    expect(redacted).toBe(true);
    expect(String((value as { detail: string }).detail)).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(String((value as { detail: string }).detail)).toContain('[redacted]');
  });

  it('catches the shapes a platform token actually has', () => {
    const samples = [
      'lh_mcp_9f2a1c7b4e8d3a6f5c2b1a9e8d7c6b5a',
      'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n-----END PRIVATE KEY-----',
    ];
    for (const sample of samples) {
      expect(scanForSecrets({ any: `值：${sample}`, }).redacted, sample).toBe(true);
    }
    // 长十六进制串（32 位以上）也是密钥常见形态
    expect(scanForSecrets({ any: 'a'.repeat(40) }).redacted).toBe(true);
  });

  it('leaves ordinary prose alone, including the word token', () => {
    const text = '这个 token 的 scope 里没有 translation.review，所以调用失败了';
    const { value, redacted } = scanForSecrets({ detail: text });
    expect(redacted).toBe(false);
    expect((value as { detail: string }).detail).toBe(text);
  });

  it('walks nested structures, not just the top level', () => {
    const { redacted } = scanForSecrets({ response: { error: { message: 'bad key sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' } } });
    expect(redacted).toBe(true);
  });
});

describe('prepareEvidence', () => {
  it('truncates over-sized evidence with a marker instead of dropping the report', () => {
    const big = { html: 'x'.repeat(20_000) };
    const prepared = prepareEvidence(big);
    expect(prepared.truncated).toBe(true);
    expect(prepared.value).toMatchObject({ truncated: true });
    expect(JSON.stringify(prepared.value).length).toBeLessThanOrEqual(4096 + 200);
  });

  it('keeps what fits, unchanged', () => {
    const small = { error: { code: 'FRAME_OVERFLOW', message: '坐标出框' } };
    const prepared = prepareEvidence(small);
    expect(prepared).toMatchObject({ value: small, redacted: false, truncated: false });
  });

  it('redacts before truncating, so a secret near the cut is not half-kept', () => {
    const prepared = prepareEvidence({ detail: `${'x'.repeat(4000)} lh_mcp_9f2a1c7b4e8d3a6f5c2b1a9e8d7c6b5a` });
    expect(JSON.stringify(prepared.value)).not.toContain('lh_mcp_9f2a');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project unit packages/domain/src/__tests__/redact.test.ts`
Expected: FAIL — `Failed to resolve import "../redact"`

- [ ] **Step 3: Implement `packages/domain/src/redact.ts`**

按值扫的四组模式（用 `String.replace`，命中的整段换成 `[redacted]`）：
1. `Bearer <token>`：`/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi`
2. JWT：`/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g`
3. PEM 块：`/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g`
4. provider 前缀与平台 token / 长十六进制：`/\b(?:sk|pk|rk|ghp|glpat|xox[baprs])[-_][A-Za-z0-9_-]{16,}/g`、`/\blh_mcp_[A-Za-z0-9]{16,}/g`、`/\b[0-9a-f]{32,}\b/gi`

`scanForSecrets`：先 `redactForAudit`（键名），再递归对象/数组把字符串过一遍上面的模式，返回 `{ value, redacted }`（`redacted` 是"有没有替换过"，不是"有没有扫过"）。

`prepareEvidence(value, maxBytes = 4096)`：先 `scanForSecrets`；`JSON.stringify` 后若 `Buffer.byteLength > maxBytes`，把 value 换成
`{ truncated: true, bytes: <原字节数>, preview: <序列化字符串的前 maxBytes 字节，可能截断在多字节字符中间，用 Buffer.subarray(...).toString('utf8') 的替换字符兜住> }`。**顺序不能反**：先脱敏再截断，否则密钥可能正好落在被保住的那一段里。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run --project unit packages/domain/src/__tests__/redact.test.ts`
Expected: PASS（4 + 3 条）

- [ ] **Step 5: Commit**

```bash
git add packages/domain/src/redact.ts packages/domain/src/__tests__/redact.test.ts packages/domain/src/index.ts
git commit -m "feat(domain): 证据脱敏加一层按值扫密钥（AuditLog 的按键名替换不够）"
```

---

### Task 2: 指纹与常量

**Files:**
- Create: `packages/contracts/src/agent-reports.ts`
- Create: `packages/contracts/src/__tests__/agent-reports.test.ts`
- Modify: `packages/contracts/src/index.ts`（加 `export * from './agent-reports';`）

**Interfaces:**
- Produces:
  - `AGENT_REPORT_SUMMARY_MAX = 2000`、`AGENT_REPORT_DETAIL_MAX = 2000`、`AGENT_REPORT_TITLE_MAX = 200`、`AGENT_REPORT_TOOL_MAX = 120`、`AGENT_REPORT_CODE_MAX = 80`、`AGENT_REPORT_MAX_ISSUES = 20`、`AGENT_EVIDENCE_MAX_BYTES = 4096`、`AGENT_ISSUE_MAX_BYTES = 8192`
  - `type AgentIssueKind = 'ui' | 'omission'`
  - `type AgentIssueStatusValue = 'open' | 'fixed' | 'wontfix'`
  - `normalizeIssueTitle(title: string): string`
  - `fingerprintIssue(issue: { tool: string; kind: AgentIssueKind; error_code?: string; title: string; screen?: string }): string`

- [ ] **Step 1: Write the failing test**

`packages/contracts/src/__tests__/agent-reports.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { fingerprintIssue, normalizeIssueTitle } from '../agent-reports';

describe('normalizeIssueTitle', () => {
  it('collapses the differences a second Agent will inevitably introduce', () => {
    const a = 'FRAME_OVERFLOW：坐标出框了';
    expect(normalizeIssueTitle('  FRAME_OVERFLOW：坐标出框了  ')).toBe(normalizeIssueTitle(a));
    expect(normalizeIssueTitle('FRAME_OVERFLOW：坐标出框了。')).toBe(normalizeIssueTitle(a));
    expect(normalizeIssueTitle('FRAME_OVERFLOW：坐标出框了！')).toBe(normalizeIssueTitle(a));
    expect(normalizeIssueTitle('FRAME_OVERFLOW：\n坐标出框了')).toBe(normalizeIssueTitle(a));
  });
});

describe('fingerprintIssue', () => {
  const base = { tool: 'upload_screen_mockup', kind: 'ui' as const, error_code: 'FRAME_OVERFLOW', title: '坐标出框了', screen: '隐私设置' };

  it('is stable for the same issue described two ways', () => {
    expect(fingerprintIssue(base)).toBe(fingerprintIssue({ ...base, title: ' 坐标出框了 ' }));
  });

  it('separates issues that differ in any of the fields that define them', () => {
    const prints = new Set([
      fingerprintIssue(base),
      fingerprintIssue({ ...base, tool: 'translate_entries' }),
      fingerprintIssue({ ...base, kind: 'omission' }),
      fingerprintIssue({ ...base, error_code: 'CANVAS_MISMATCH' }),
      fingerprintIssue({ ...base, screen: '订单详情' }),
    ]);
    expect(prints.size).toBe(5);
  });

  it('treats a missing error code and a missing screen as empty, not as another value', () => {
    const { error_code: _code, screen: _screen, ...withoutBoth } = base;
    expect(fingerprintIssue(withoutBoth)).toBe(fingerprintIssue({ ...withoutBoth, error_code: '', screen: '' }));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project unit packages/contracts/src/__tests__/agent-reports.test.ts`
Expected: FAIL — `Failed to resolve import "../agent-reports"`

- [ ] **Step 3: Implement `packages/contracts/src/agent-reports.ts`**

`normalizeIssueTitle`：去掉全部空白（含换行）→ 去掉句末的 `。．.!！?？；;` → ASCII 字母转小写（中文不动）。

`fingerprintIssue`：用 Node 的 `createHash('sha256')` 对 `[tool, kind, error_code ?? '', normalizeIssueTitle(title), screen ?? ''].join('\u0000')` 取十六进制前 32 位（与仓库别处的 `contentHash` 同一种做法）。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run --project unit packages/contracts/src/__tests__/agent-reports.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src/agent-reports.ts packages/contracts/src/__tests__/agent-reports.test.ts packages/contracts/src/index.ts
git commit -m "feat(contracts): 反馈指纹与上限常量"
```

---

### Task 3: 两张表 + 迁移 + RLS

**Files:**
- Modify: `packages/database/prisma/schema.prisma`（末尾追加两个 model 与一个 enum）
- Create: `packages/database/prisma/migrations/<timestamp>_agent_reports/migration.sql`（由 prisma 生成）
- Modify: `scripts/append-rls.py`（`TENANT_TABLES` 加 `agent_reports`、`agent_report_issues`）

**Interfaces:**
- Produces: Prisma 模型 `AgentReport`、`AgentReportIssue`、枚举 `AgentIssueKind`、`AgentIssueStatus`；生成出来的 `prisma.agentReport` / `prisma.agentReportIssue` 客户端属性。

- [ ] **Step 1: 写 schema**

`packages/database/prisma/schema.prisma` 追加（照 `AuditLog` 的写法）：

```prisma
enum AgentIssueKind {
  UI
  OMISSION
}

enum AgentIssueStatus {
  OPEN
  FIXED
  WONTFIX
}

model AgentReport {
  id             String   @id @default(uuid()) @db.Uuid
  organizationId String   @map("organization_id") @db.Uuid
  projectId      String?  @map("project_id") @db.Uuid
  actorId        String?  @map("actor_id") @db.Uuid
  actorType      String   @default("mcp") @map("actor_type")
  mcpClientId    String?  @map("mcp_client_id") @db.Uuid
  sessionId      String?  @map("session_id")
  summary        String
  issueCount     Int      @map("issue_count")
  createdAt      DateTime @default(now()) @map("created_at")

  organization Organization @relation(fields: [organizationId], references: [id], onDelete: Cascade)
  issues       AgentReportIssue[]

  @@unique([organizationId, mcpClientId, sessionId])
  @@index([organizationId, createdAt])
  @@map("agent_reports")
}

model AgentReportIssue {
  id             String            @id @default(uuid()) @db.Uuid
  organizationId String            @map("organization_id") @db.Uuid
  reportId       String            @map("report_id") @db.Uuid
  projectId      String?           @map("project_id") @db.Uuid
  kind           AgentIssueKind
  status         AgentIssueStatus  @default(OPEN)
  tool           String
  errorCode      String?           @map("error_code")
  title          String
  detail         String
  screen         String?
  severity       String?
  evidenceInput  Json?             @map("evidence_input")
  evidenceReturn Json?             @map("evidence_return")
  fingerprint    String
  occurrences    Int               @default(1)
  resolvedNote   String?           @map("resolved_note")
  createdAt      DateTime          @default(now()) @map("created_at")
  updatedAt      DateTime          @updatedAt @map("updated_at")

  organization Organization @relation(fields: [organizationId], references: [id], onDelete: Cascade)
  report       AgentReport @relation(fields: [reportId], references: [id], onDelete: Cascade)

  @@index([organizationId, fingerprint])
  @@index([organizationId, status, createdAt])
  @@map("agent_report_issues")
}
```

注意：`Organization` 模型上要补两条反向关系字段（`agentReports AgentReport[]`、`agentReportIssues AgentReportIssue[]`），否则 `prisma validate` 报错。

- [ ] **Step 2: 生成迁移并挂 RLS**

```bash
# 注意：**不要**在 pnpm 后面加 `--`。字面的 `--` 会经 run-with-env 传下去、终止 prisma 的选项解析，
# `--name` 不生效，prisma 就停在一个交互式 `? Enter a name for the new migration:` 提示上无限等待
# （没有报错、库里也没有活动，看起来像卡住）。
pnpm --filter @localehub/database migrate:dev --create-only --name agent_reports
python3 scripts/append-rls.py packages/database/prisma/migrations/<上一步生成的目录>
```

Expected：迁移目录里出现 `migration.sql`（含两张表的 `CREATE TABLE`）与追加的 `tenant_isolation` 策略；
`grep -c 'CREATE POLICY' packages/database/prisma/migrations/<dir>/migration.sql` 输出 `2`
（`grep -c tenant_isolation` 会是 `4`：`append-rls.py` 每张表都写 `DROP POLICY IF EXISTS` + `CREATE POLICY`）。

- [ ] **Step 3: 应用迁移并生成客户端**

```bash
pnpm --filter @localehub/database migrate:deploy
pnpm --filter @localehub/database generate
```

Expected：`migrate:deploy` 输出 `Applying migration ...`，无错误；`prisma.agentReport` 在类型里可用。

- [ ] **Step 4: 验证 RLS 真的生效（手工一次，结果写进提交信息）**

```bash
docker exec localehub-postgres-1 psql -U postgres -d localehub -c "\d+ agent_report_issues" | grep -i policy
# 容器里的超级用户是 postgres（不是 localehub，-U localehub 会报 role does not exist）
```

Expected：列出 `tenant_isolation`，且 `USING (organization_id = current_organization_id() OR rls_bypassed())`。
（隔离本身的自动化断言在 Task 4 的集成测试里。）

- [ ] **Step 5: Commit**

```bash
git add packages/database/prisma scripts/append-rls.py
git commit -m "feat(db): 反馈两张表（agent_reports / agent_report_issues）与 RLS 策略"
```

---

### Task 4: 写入路径 `recordAgentReport`

**Files:**
- Create: `packages/domain/src/agent-reports.ts`
- Modify: `packages/domain/src/index.ts`
- Test: `apps/e2e-demo/src/agent-reports.integration.test.ts`（新建；集成测试需要真库）

**Interfaces:**
- Consumes: `prepareEvidence`（Task 1）、`fingerprintIssue` 与上限常量（Task 2）、两张表（Task 3）
- Produces:
  - `recordAgentReport(input: AgentReportWriteInput, tx: Prisma.TransactionClient): Promise<AgentReportWriteResult>`
    其中
    ```ts
    export interface AgentReportWriteInput {
      organizationId: string;
      actorId: string | null;
      mcpClientId: string | null;
      sessionId: string | null;
      projectId: string | null;
      summary: string;
      issues: readonly {
        kind: AgentIssueKind; tool: string; error_code?: string; title: string; detail: string;
        screen?: string; severity?: string; input?: unknown; response?: unknown;
      }[];
    }
    export interface AgentReportWriteResult {
      reportId: string;
      recorded: number;
      issues: { id: string; kind: AgentIssueKind; fingerprint: string; occurrences: number; seenBefore: number }[];
    }
    ```
  - `writeAgentReport(tenant: TenantPrisma, actor: ActorContext, input: Omit<AgentReportWriteInput, 'organizationId'|'actorId'|'mcpClientId'>): Promise<AgentReportWriteResult>`
    —— 从 actor 取组织与调用者，自己开 `withOrganizationBulk` 事务（写入量由调用方决定）。

- [ ] **Step 1: 写失败的集成测试**

`apps/e2e-demo/src/agent-reports.integration.test.ts`，照 `apps/e2e-demo/src/mockups.integration.test.ts` 的骨架（登录、建用户、`beforeAll`/`afterAll` 清理）。三条断言：

```ts
it('stores issues with their evidence, and counts a repeat as seen-before', async () => {
  const first = await report({ sessionId: 's1', issues: [issue({ title: '坐标出框了' })] });
  expect(first.recorded).toBe(1);
  expect(first.issues[0]!.seenBefore).toBe(0);

  const second = await report({ sessionId: 's2', issues: [issue({ title: '坐标出框了！' })] });
  // 标题只差一个句末标点：同一个指纹
  expect(second.issues[0]!.fingerprint).toBe(first.issues[0]!.fingerprint);
  expect(second.issues[0]!.seenBefore).toBe(1);
});

it('collapses identical issues inside one call and counts them', async () => {
  const result = await report({ sessionId: 's3', issues: [issue({}), issue({})] });
  expect(result.recorded).toBe(1);
  expect(result.issues[0]!.occurrences).toBe(2);
});

it('keeps one organization’s reports out of another’s reach', async () => {
  // 用第二个组织的 token 读自己的报告，必须读不到第一个组织刚写的那条
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project integration agent-reports`
（**不要**用 `pnpm test:integration -- agent-reports`：那个 `--` 之后的过滤词不会生效，整跑 15 个文件。
Task 4 的实现者实测过。）
Expected: FAIL — `writeAgentReport is not a function`（或模块不存在）

- [ ] **Step 3: Implement `packages/domain/src/agent-reports.ts`（写入部分）**

要点：
- `summarize` 每条 issue 时用 `prepareEvidence` 处理 `input`/`response`，`title` 用 `normalizeIssueTitle` 存吗？**不**——库存原文（页面要看人话），只有指纹用归一化后的。
- 一次调用里按指纹去重：相同指纹合并成一行，`occurrences` 记合并了几条。
- `seenBefore` = 该指纹在**本组织**、**本次调用之前**的行数（`tx.agentReportIssue.count({ where: { organizationId, fingerprint } })`，在插入前算）。
- `sessionId` 非空时按 `@@unique([organizationId, mcpClientId, sessionId])` 找已有 report：找到就追加 issues 并更新 `summary`/`issueCount`，找不到就新建。
- 一条 issue 的 `JSON.stringify(prepared.input).length + ...return` 超过 `AGENT_ISSUE_MAX_BYTES` 时，把两个证据都换成截断形态（复用 `prepareEvidence` 的返回值，二次确认总字节）。
- **字段名的边界就在这个函数里**：入参是**上线协议的形状**（`error_code`、`sessionId`），写库时映射到 Prisma 的**驼峰列**（`errorCode`）；别把 snake_case 一路带进 Prisma 调用。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run --project integration agent-reports`
Expected: PASS（3 条）

- [ ] **Step 5: Commit**

```bash
git add packages/domain/src/agent-reports.ts packages/domain/src/index.ts apps/e2e-demo/src/agent-reports.integration.test.ts
git commit -m "feat(domain): recordAgentReport —— 证据脱敏截断、指纹归并、重试按 session 归口"
```

---

### Task 5: 读与 triage（含平台侧闸门）

**Files:**
- Modify: `packages/domain/src/agent-reports.ts`
- Modify: `apps/e2e-demo/src/agent-reports.integration.test.ts`

**Interfaces:**
- Produces:
  - `withPlatformStaff<T>(tenant: TenantPrisma, actor: ActorContext, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>`
    —— **唯一**调用 `withoutTenantScope` 的地方；`actor.isPlatformAdmin !== true` 时抛 `LocaleHubError(ErrorCode.ROLE_INSUFFICIENT, '只有平台侧能读所有组织的反馈', 403)`（仓库里没有 `FORBIDDEN` 这个码；平台侧另一处闸门 `platform.controller.ts` 用的也是 `ROLE_INSUFFICIENT`）。
  - `listAgentReports(tenant, actor, filters: { status?: AgentIssueStatusValue; kind?: AgentIssueKind; limit?: number }): Promise<AgentReportListItem[]>`
    按指纹归并返回：`{ fingerprint, kind, tool, errorCode, title, screen, organizationId, projectId, summary, reportId, sessionId, occurrences, openCount, fixedCount, lastSeenAt, sampleDetail, evidenceInput, evidenceReturn }`，默认只含 `status: 'open'`，按 `occurrences` 降序。`summary` / `reportId` / `sessionId` 是**最新那次上报**的上下文（总结必填就是为了让它跟着问题一起回来；0 条问题的收尾存在库里，但这一版没有工具列出来）。
  - `setAgentReportStatus(tenant, actor, input: { fingerprint: string; status: AgentIssueStatusValue; note?: string }): Promise<{ updated: number }>`
    按指纹把该指纹下的**所有**行一起改，`note` 写进每行的 `resolvedNote`。

- [ ] **Step 1: Write the failing tests**

在同一个集成测试文件里追加：

```ts
it('refuses the maintenance reads to anyone who is not platform staff', async () => {
  await expect(listReports({ actor: regularActor })).rejects.toThrow(/只有平台侧/);
});

it('groups by fingerprint, counts recurrence after a fix, and marks the whole group', async () => {
  // 同一条报两次 → 一组、occurrences 2
  // 标 fixed → 组内所有行都 fixed
  // 再报一次 → 新的一行 open，组里变成 fixed 2 / open 1，而不是把已修的那组翻回 open
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project integration agent-reports`
Expected: FAIL — `withPlatformStaff is not a function`

- [ ] **Step 3: Implement the three functions**

`listAgentReports` 用 `withPlatformStaff` 开事务后按 `fingerprint` 分组（`groupBy` 或取回后内存分组，行数量级小，内存分组更简单）；`setAgentReportStatus` 用 `updateMany({ where: { fingerprint } })`。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run --project integration agent-reports`
Expected: PASS（整个集成套件 + 新增的几条；Task 4 已有 3 条，本任务再加 2 条）

- [ ] **Step 5: Commit**

```bash
git add packages/domain/src/agent-reports.ts apps/e2e-demo/src/agent-reports.integration.test.ts
git commit -m "feat(domain): 反馈的读与 triage，跨组织读收进 withPlatformStaff 一个入口"
```

---

### Task 6: 三个 MCP 工具的契约

**Files:**
- Modify: `packages/contracts/src/mcp-tools.ts`（`REMOTE_MCP_TOOLS`、`remoteToolSchemas`）
- Modify: `packages/contracts/src/__tests__/mcp-tools.test.ts`

**Interfaces:**
- Consumes: Task 2 的常量
- Produces: `remoteToolSchemas.report_session` / `.get_agent_reports` / `.update_agent_report`（zod）

- [ ] **Step 1: Write the failing test**

在 `mcp-tools.test.ts` 里追加：三个名字出现在 `REMOTE_MCP_TOOLS`；`report_session` **不在** `REMOTE_MCP_TOOL_SCOPES` 里（这是它的定义特征：谁都能调）；`report_session` 的 schema 里 `summary` 必填、`issues` 最多 20 条、`kind` 只收 `'ui' | 'omission'`；`update_agent_report` 的 `status` 只收三个值。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project unit packages/contracts/src/__tests__/mcp-tools.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement the schemas**

`report_session` 的 `description` 必须写清：**这是给平台的反馈通道，不是给用户的**；什么时候调（收尾时，即使没有也调）；报什么（UI 问题 / 遗漏问题）；**不报什么**（用户的业务问题、别的产品的 bug）；证据要给原始输入与平台返回。两个维护工具的 `description` 写明只对平台侧开放。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run --project unit packages/contracts/src/__tests__/mcp-tools.test.ts`
Expected: PASS；同时 `pnpm --filter @localehub/contracts build` 通过

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src/mcp-tools.ts packages/contracts/src/__tests__/mcp-tools.test.ts
git commit -m "feat(contracts): report_session / get_agent_reports / update_agent_report 三个工具契约"
```

---

### Task 7: MCP 侧的注册、闸门与限流

**Files:**
- Create: `apps/mcp-remote/src/report-rate-limit.ts`
- Modify: `apps/mcp-remote/src/server.ts`（三个 `define` + `WRITE_TOOLS`）
- Test: `apps/e2e-demo/src/agent-reports.integration.test.ts`（走真 MCP 客户端）

**Interfaces:**
- Consumes: Task 4/5 的 domain 函数、Task 6 的 schema
- Produces: `createReportLimiter(redis: IORedis | null, perMinute = 6): (key: string) => Promise<{ allowed: boolean; retryAfterSeconds: number }>`

- [ ] **Step 1: Write the failing test**

集成测试里用 `apps/e2e-demo/src/mockups.integration.test.ts` 那套 MCP 客户端，断三条：
1. `report_session` 用**默认 scope 的 token** 能调通（这是它的定义特征——不加 scope）；返回里有 `reportId` 与 `issues[].seenBefore`。
2. `get_agent_reports` 用普通 token 调 → `isError`，消息含"只有平台侧"；用平台管理员的 token 调 → 返回分好组的列表。
3. 连调 7 次 `report_session` → 第 7 次 `isError` 且消息里给出 retry-after（限流生效）；单元测试里再单独测 limiter 的降级（`redis = null` 时仍计数）。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project integration agent-reports`
Expected: FAIL — 工具不存在

- [ ] **Step 3: Implement**

`define('report_session', ...)`：先 `assertProjectBound`（`input.project_id` 存在时）/`assertRole`，再限流（key = `mcpClientId ?? actor.userId`），再 `writeAgentReport`。
`define('get_agent_reports', ...)`：`if (!actor.isPlatformAdmin) throw LocaleHubError(FORBIDDEN, '只有平台侧能读所有组织的反馈', 403)`，然后 `listAgentReports`。
`define('update_agent_report', ...)`：同样闸门，然后 `setAgentReportStatus`。
`WRITE_TOOLS` 加 `report_session` 与 `update_agent_report`（`destructiveHint` 保持 false）。

限流器照 `apps/mcp-remote/src/qa-queue.ts` 的 IORedis 用法：`INCR` + `EXPIRE` 窗口计数；`redis` 为 null（连不上）时退回 `Map`，并 `logger.warn` 一次。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run --project integration agent-reports`
Expected: PASS；`pnpm --filter @localehub/mcp-remote typecheck` 通过

- [ ] **Step 5: Commit**

```bash
git add apps/mcp-remote/src/report-rate-limit.ts apps/mcp-remote/src/server.ts apps/e2e-demo/src/agent-reports.integration.test.ts
git commit -m "feat(mcp): report_session 与两个维护工具（含 Redis 限流与平台侧闸门）"
```

---

### Task 8: 教学、文档与计数

**Files:**
- Modify: `packages/contracts/src/mcp-guide.ts`（`REMOTE_MCP_INSTRUCTIONS`、五个 prompt、sketch guide 新增小节）
- Modify: `packages/contracts/src/__tests__/mockup-report.test.ts` 或新建 `packages/contracts/src/__tests__/feedback-guide.test.ts`
- Modify: `docs/MCP.md`（新小节 + 工具清单 + 计数）、`README.md`、`apps/web/src/app/mcp/page.tsx`

**Interfaces:**
- Consumes: Task 6 的工具名与描述

- [ ] **Step 1: Write the failing test**

五个 prompt 分散在两处，测试也要落在两处：三个有导出构造函数（`remoteImportPrompt`、`remoteSketchPrompt`、`remoteScreenMapPrompt`，都在 `packages/contracts/src/mcp-guide.ts`），另两个（`review-localization-changes`、`fix-translation-issues`）的正文写在 `apps/mcp-remote/src/server.ts` 的注册里。

新建 `packages/contracts/src/__tests__/feedback-guide.test.ts`：

```ts
it('tells every agent to wrap up with a report, from instructions and from the three guides’ prompts', () => {
  expect(REMOTE_MCP_INSTRUCTIONS).toContain('report_session');
  expect(REMOTE_MCP_INSTRUCTIONS).toContain('收尾');
  for (const prompt of [remoteImportPrompt({}), remoteSketchPrompt({ projectId: 'p', page: 'x' }), remoteScreenMapPrompt({ projectId: 'p' })]) {
    expect(prompt).toContain('report_session');
  }
});
```

同时改 `apps/mcp-remote/src/__tests__/guide.test.ts`：断言另两个 prompt 的正文里也出现 `report_session`。

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run --project unit packages/contracts/src/__tests__/feedback-guide.test.ts`
Expected: FAIL

- [ ] **Step 3: 写文案**

- `instructions` 新增「收尾」一段：结束前调一次 `report_session`，写清做了什么/平台现在什么状态/还剩什么；遇到 **UI 问题**（界面还原不对、标记位置错、平台报告与实际不符）或**遗漏**（该传的屏没传、该导的 key 没导）就一并报上，**带原始输入与平台返回**；不报用户的业务问题。
- 五个 prompt 末尾各加一步：`localehub://screen-sketch-guide` 里新增一小节"收尾上报"，给出两类问题各一个具体例子（就用 §1.79 那三个真实实例）。
- `docs/MCP.md`：工具清单加三个名字、`22` → `25`、`10` 写 → `12` 写、"其余 12 个为只读" → `13`；新增一节说明这个回路（谁报、谁读、怎么 triage）。
- `README.md:118` 的 `22 个平台工具` → `25 个`。
- web `/mcp` 页的工具清单补三个名字。

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run --project unit packages/contracts apps/mcp-remote`（两个文件都在里面）以及 `node scripts/check-mcp-tool-pages.mjs`

- [ ] **Step 5: Commit**

```bash
git add packages/contracts/src/mcp-guide.ts packages/contracts/src/__tests__/feedback-guide.test.ts docs/MCP.md README.md apps/web/src/app/mcp/page.tsx
git commit -m "docs(mcp): 教学里加「收尾上报」，并更新工具计数与清单"
```

---

### Task 9: 端到端检查脚本、STATUS 与部署

**Files:**
- Create: `scripts/check-agent-reports.mjs`
- Modify: `docs/STATUS.md`

**Interfaces:**
- Consumes: 前面全部

- [ ] **Step 1: 写检查脚本**

照 `scripts/check-mcp-sketch-guide.mjs` 的骨架：建探针项目与两把 token（普通 + 平台管理员），然后依次——
1. 普通 token 调 `report_session`，带一条 UI 问题（含 `input`/`response`，其中 `response` 里**故意塞一个假 token**）；
2. 断言返回值有 `reportId`、`seenBefore: 0`；
3. 同样的指纹再报一次（标题只差句末标点）→ `seenBefore: 1`；
4. 平台管理员 token 调 `get_agent_reports` → 看到该指纹、`occurrences: 2`；
5. 调 `update_agent_report` 标 `fixed` → 再读，`fixedCount: 2`；
6. 再报同一条 → 组里出现 `open: 1`（复发可见）；
7. 用普通 token 调 `get_agent_reports` → `isError`；
8. 直接从库里（psql）确认那条证据里的假 token 是 `[redacted]`。
最后清理项目与临时数据，`RESULT:` 打印结论。

- [ ] **Step 2: 跑一遍，确认全绿**

Run: `node scripts/check-agent-reports.mjs`
Expected: 每一行 `ok`，最后 `RESULT: 反馈回路通了……`

- [ ] **Step 3: 全量验证**

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm test:integration
```
Expected: 全绿（单元与集成条数都比开工前多）

- [ ] **Step 4: 部署并复验服务面**

```bash
./scripts/deploy-local.sh 'report_session:/app/packages/contracts/dist/mcp-tools.js'
node scripts/check-agent-reports.mjs && node scripts/check-mcp-tool-pages.mjs && node scripts/check-mcp-onboarding.mjs
```

- [ ] **Step 5: STATUS 与提交**

`docs/STATUS.md` 追加 §1.83：为什么做（Agent 的摩擦在会话结束时蒸发，今天修的那些全靠人读出来）、三个工具与两张表、指纹与归并的取舍、`withPlatformStaff` 是本仓库第一处**读租户内容**的 RLS 旁路调用（另有 27 处是身份管线；附一句：旁路是会话开关，DB 层不限角色，所以守在代码里）、限流为什么必须走 Redis，以及验证数字。

```bash
git add scripts/check-agent-reports.mjs docs/STATUS.md
git commit -m "test(e2e): 反馈回路的端到端检查；STATUS §1.83"
```
