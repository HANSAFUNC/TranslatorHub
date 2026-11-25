'use client';

import { useMemo, useState } from 'react';
import { Inbox, MessagesSquare, ShieldAlert } from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { StatCard } from '@/components/stat-card';
import { timeAgo, useAsync } from '@/components/use-async';
import { get, type Me } from '@/lib/api';

/**
 * Agent feedback: what the organization's own agents hit, in their own words.
 *
 * An agent ends a session with one `report_session` call — a wrap-up plus the problems it ran into —
 * and those problems land here, grouped by fingerprint so that one wall ten agents hit reads as one
 * line with a count instead of ten reports. The page is a sibling of the audit trail and shares its
 * gate: both are an organization-wide view of raw work, and this one hands back the verbatim tool
 * payloads an agent sent alongside its prose.
 *
 * **Read-only, deliberately.** Marking a group 已修 closes the *fingerprint* for every organization
 * that hit the same wall, so triage is the platform-side MCP tool `update_agent_report` and its
 * staff gate. There is no status endpoint behind this page and there should not be one — a button
 * here would let one tenant close a platform defect for everybody else. What the page gives a
 * maintainer instead is the fingerprint to hand to that tool, and the evidence to judge it with.
 */

type FeedbackStatus = 'open' | 'fixed' | 'wontfix';
type StatusFilter = FeedbackStatus | 'all';
type KindFilter = 'ui' | 'omission' | 'all';
type PlatformFilter = Platform | 'all';
type Platform = 'web' | 'ios' | 'android' | 'universal';

/** One fingerprint, as `GET /organization/agent-feedback` returns it. */
interface FeedbackItem {
  fingerprint: string;
  kind: 'ui' | 'omission';
  /** The newest row's status; the counts below are the group's history. */
  status: FeedbackStatus;
  tool: string;
  errorCode: string | null;
  title: string;
  /**
   * The newest sighting's own words — named the way the MCP tool's read names it, so the page and
   * the maintenance tool hand a reader the same fields.
   */
  sampleDetail: string;
  screen: string | null;
  /** The end the newest sighting was on; null when that caller did not name one. */
  platform: Platform | null;
  /** The project's name, when the newest sighting named a project. */
  projectName: string | null;
  /**
   * Which credential filed it — the MCP token's name and the prefix of its secret, taken from the
   * token rather than from anything the Agent said about itself.
   */
  reporter: { name: string; tokenPrefix: string } | null;
  severity: string | null;
  occurrences: number;
  openCount: number;
  fixedCount: number;
  lastSeenAt: string;
  /** The wrap-up of the session the newest sighting came in on. */
  summary: string;
  reportId: string;
  sessionId: string | null;
  evidenceInput: unknown;
  evidenceReturn: unknown;
  resolvedNote: string | null;
}

interface FeedbackRead {
  items: FeedbackItem[];
  counts: { open: number; fixed: number; wontfix: number; reports: number };
}

const KIND_LABEL: Record<FeedbackItem['kind'], string> = { ui: 'UI 问题', omission: '遗漏' };
const STATUS_LABEL: Record<FeedbackStatus, string> = { open: '待处理', fixed: '已修', wontfix: '不修' };
/**
 * `open` is red because that is what `StatusBadge` colours `OPEN` everywhere else in the product —
 * one state, one colour — and because a queue of walls nobody has answered yet is worth looking at.
 */
const STATUS_TONE: Record<FeedbackStatus, 'destructive' | 'success' | 'muted'> = {
  open: 'destructive',
  fixed: 'success',
  wontfix: 'muted',
};

/** The statuses the page can ask for, in the order triage works through them. */
const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'open', label: '待处理' },
  { value: 'fixed', label: '已修' },
  { value: 'wontfix', label: '不修' },
  { value: 'all', label: '全部' },
];

const KIND_FILTERS: { value: KindFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'ui', label: 'UI 问题' },
  { value: 'omission', label: '遗漏' },
];

/**
 * The ends an issue can be filed under, in the product's own spelling.
 *
 * `all` comes first because an issue without an end is still an issue: every row filed before callers
 * could say one is null, and a default that hid those would hide the entire history.
 */
const PLATFORM_FILTERS: { value: PlatformFilter; label: string }[] = [
  { value: 'all', label: '全部端' },
  { value: 'ios', label: 'iOS' },
  { value: 'android', label: '安卓' },
  { value: 'web', label: 'Web' },
  { value: 'universal', label: '通用' },
];
const PLATFORM_LABEL: Record<Platform, string> = { ios: 'iOS', android: '安卓', web: 'Web', universal: '通用' };

/** `null` and `undefined` are both "the agent sent no evidence"; JSON.stringify can return undefined. */
function asJson(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? String(value);
}

/**
 * Whether a block of prose is longer than the clamp that shows it.
 *
 * Only decides whether to offer a toggle at all — the clamp does the visual work. Three lines of
 * Chinese at 390px is around sixty characters, so ninety deliberately errs towards folding: a
 * toggle that turns out to do nothing visible is harmless, whereas text the clamp hid with no way
 * to reach it is not. The line count is there because the agent writes real paragraphs, and a
 * summary of five short lines is long on screen at any character count.
 *
 * Deliberately not measured from the DOM: a card that decided its own height would flip the toggle
 * on and off during hydration.
 */
const LONG_TEXT = 90;

function isLongText(text: string): boolean {
  return text.length > LONG_TEXT || text.split('\n').filter((line) => line.trim()).length > 3;
}

/**
 * The session wrap-up — why the agent was there at all.
 *
 * Folded to three lines by default, because this is the one block that repeats: an agent filing
 * five issues from one session stamps the same wrap-up onto all five groups, and printed in full on
 * every card it is what made the page unreadable for exactly the shape `report_session` invites
 * (one session, several problems). The label stays, and so does the escape hatch: the full text is
 * one click away, and the paragraph *is* the toggle, not a preview beside one.
 */
function WrapUp({ item, sameAsPrevious }: { item: FeedbackItem; sameAsPrevious: boolean }) {
  const long = isLongText(item.summary);
  const header = (
    <span className="flex flex-wrap items-center gap-2">
      <span className="text-muted-foreground text-xs font-medium">最近一次收尾的总结</span>
      {/* Two adjacent groups from one session are the same wrap-up word for word — say so instead of
          leaving the reader to work out why the block looks familiar. Simple on purpose: it is a
          comparison of the report id on the card beside this one, nothing more. */}
      {sameAsPrevious ? (
        <Badge variant="outline" className="text-[10px]">
          同上一次收尾
        </Badge>
      ) : null}
      {long ? (
        <>
          <span className="text-muted-foreground ml-auto text-xs group-open:hidden">展开</span>
          <span className="text-muted-foreground ml-auto hidden text-xs group-open:inline">收起</span>
        </>
      ) : null}
    </span>
  );

  if (!long) {
    return (
      <div className="bg-muted/50 rounded-md px-3 py-2">
        {header}
        <p className="mt-1 whitespace-pre-wrap">{item.summary}</p>
      </div>
    );
  }
  return (
    <details className="bg-muted/50 group rounded-md px-3 py-2">
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        {header}
        {/* A `span` rather than a `p`: `<summary>` admits phrasing content, and a paragraph in it is
            invalid HTML that browsers render anyway. `line-clamp` is what folds it and lifts the
            fold, display included — which is why this carries no `block` to fight it with. */}
        <span className="mt-1 line-clamp-3 whitespace-pre-wrap group-open:line-clamp-none">{item.summary}</span>
      </summary>
    </details>
  );
}

/**
 * The agent's raw input and the platform's answer for one sighting.
 *
 * Collapsed by default: it is the most useful thing on the page when a maintainer is judging a
 * report and the noisiest when they are scanning a list of them.
 */
function Evidence({ item }: { item: FeedbackItem }) {
  const hasInput = item.evidenceInput !== null && item.evidenceInput !== undefined;
  const hasReturn = item.evidenceReturn !== null && item.evidenceReturn !== undefined;
  if (!hasInput && !hasReturn) {
    return (
      <p className="text-muted-foreground text-xs">
        这次上报没有附证据：Agent 只写了话，没把调用工具时的原始输入和平台返回带上。
      </p>
    );
  }
  return (
    <details className="rounded-md border">
      <summary className="text-muted-foreground cursor-pointer select-none px-3 py-2 text-xs">
        证据：Agent 调用工具时的原始输入与平台返回
      </summary>
      <div className="flex flex-col gap-3 border-t px-3 py-3">
        {hasInput ? (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs font-medium">调用输入 input</span>
            <pre className="bg-muted/50 max-h-64 overflow-auto rounded p-2 font-mono text-xs">{asJson(item.evidenceInput)}</pre>
          </div>
        ) : null}
        {hasReturn ? (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs font-medium">平台返回 response</span>
            <pre className="bg-muted/50 max-h-64 overflow-auto rounded p-2 font-mono text-xs">{asJson(item.evidenceReturn)}</pre>
          </div>
        ) : null}
        <p className="text-muted-foreground text-xs">
          来自 report_session 随这条问题一起上报的 input / response，落库前已按密钥规则清洗（命中处是 [redacted]）。
        </p>
      </div>
    </details>
  );
}

/**
 * Whether the card above this one was filed under the same session, and therefore prints the same
 * wrap-up word for word.
 *
 * About the page rather than about the data: the point is that the reader has just read this exact
 * paragraph one card ago, so it needs a word of explanation rather than another full printing.
 * `reportId` is never empty, so the first card cannot match by accident.
 */
function filedUnderSameWrapUp(items: readonly FeedbackItem[], index: number): boolean {
  const previous = items[index - 1];
  return previous !== undefined && previous.reportId === items[index]?.reportId;
}

function FeedbackCard({ item, sameWrapUpAsPrevious }: { item: FeedbackItem; sameWrapUpAsPrevious: boolean }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base leading-snug">
          <Badge variant="muted">{KIND_LABEL[item.kind]}</Badge>
          <Badge variant={STATUS_TONE[item.status]}>{STATUS_LABEL[item.status]}</Badge>
          <span className="min-w-0">{item.title}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <WrapUp item={item} sameAsPrevious={sameWrapUpAsPrevious} />

        <p className="whitespace-pre-wrap">{item.sampleDetail}</p>

        {item.resolvedNote ? (
          <div className="rounded-md border px-3 py-2">
            <div className="text-muted-foreground mb-1 text-xs font-medium">平台的处理说明</div>
            <p className="whitespace-pre-wrap">{item.resolvedNote}</p>
          </div>
        ) : null}

        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-mono">{item.tool}</span>
          {item.errorCode ? <span className="font-mono">{item.errorCode}</span> : null}
          {item.platform ? <span>{PLATFORM_LABEL[item.platform]}</span> : null}
          {item.screen ? <span>屏幕：{item.screen}</span> : null}
          {item.severity ? <span>严重度：{item.severity}</span> : null}
          <span>
            出现 {item.occurrences} 次 · 最后 {timeAgo(item.lastSeenAt)}
          </span>
          {item.openCount > 0 ? <span>待处理 {item.openCount}</span> : null}
          {item.fixedCount > 0 ? <span>已修 {item.fixedCount}</span> : null}
        </div>

        {/* Who filed it, from the token rather than from anything the Agent said about itself: the
            name is what the team called that token, the prefix what an operator revokes. */}
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {item.reporter ? (
            <span className="font-mono">
              {item.reporter.name} · {item.reporter.tokenPrefix}…
            </span>
          ) : (
            <span>（没有 token 记录）</span>
          )}
          {item.projectName ? <span>项目：{item.projectName}</span> : null}
          {item.sessionId ? <span className="font-mono">会话 {item.sessionId}</span> : null}
        </div>

        {/* The one thing a maintainer needs to act: triage takes a fingerprint, and this page has
            no button to give it, so the value itself has to be readable and selectable. */}
        <div className="text-muted-foreground flex flex-wrap items-baseline gap-x-2 text-xs">
          <span>指纹</span>
          <span className="select-all break-all font-mono">{item.fingerprint}</span>
          <span className="opacity-70">（交给 MCP 的 update_agent_report）</span>
        </div>

        <Evidence item={item} />
      </CardContent>
    </Card>
  );
}

export default function FeedbackPage() {
  const [status, setStatus] = useState<StatusFilter>('open');
  const [kind, setKind] = useState<KindFilter>('all');
  const [platform, setPlatform] = useState<PlatformFilter>('all');
  const [search, setSearch] = useState('');

  const { data: me } = useAsync(() => get<Me>('/auth/me'), []);
  // Status and kind narrow the read server-side, because both decide which *groups* come back (a
  // group is a fingerprint's rows, and `status` counts them). The keyword cannot: it is a look at
  // what already arrived, so it filters in the browser.
  const query = new URLSearchParams({ status, kind, platform });
  const { data, error, loading } = useAsync(() => get<FeedbackRead>(`/organization/agent-feedback?${query}`), [
    status,
    kind,
    platform,
  ]);

  const keyword = search.trim().toLowerCase();
  const items = useMemo(() => {
    const all = data?.items ?? [];
    if (!keyword) return all;
    return all.filter((item) => `${item.title}\n${item.sampleDetail}`.toLowerCase().includes(keyword));
  }, [data, keyword]);

  const canRead = me ? me.isPlatformAdmin || me.role === 'ORG_OWNER' || me.role === 'ORG_ADMIN' : null;

  return (
    <>
      <PageHeader
        title="Agent 反馈"
        description="Agent 在每次收尾时把这一轮踩到的坑报上来——哪一屏平台画错了、少了什么、工具的返回哪里对不上；这里就是这些报告落地的地方，按指纹归并，同一个问题被报几次都只占一行。处理（标已修 / 不修）走 MCP 的 update_agent_report 工具，因为这个动作对所有撞上同一堵墙的组织一起生效——这个页面只读，没有按钮。"
      />

      <ErrorAlert error={error} />

      {canRead === false ? (
        <Alert variant="info">
          <ShieldAlert />
          <AlertTitle>无权查看</AlertTitle>
          <AlertDescription>
            Agent 反馈带着 Agent 对项目的描述，以及它调用工具时的原始输入，仅组织所有者 / 管理员可读。
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {/* 计数按「问题行」而不是「分组」：一组可能这次已修、下次又撞上，而这三个数字正是下面
                状态筛选的依据。 */}
            <StatCard label="待处理" value={data?.counts.open ?? 0} hint="还没处理的条数" />
            <StatCard label="已修" value={data?.counts.fixed ?? 0} hint="平台已改掉的" />
            <StatCard label="不修" value={data?.counts.wontfix ?? 0} hint="明确不做的" />
            <StatCard label="收尾报告" value={data?.counts.reports ?? 0} hint="report_session 的次数" />
          </div>

          <Card className="mt-6">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <MessagesSquare className="size-4" />
                反馈分组
              </CardTitle>
              <CardDescription>出现次数多的在前，其次是最近出现的；一组里的计数是它历史上所有上报的合计</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground text-xs">状态</span>
                {STATUS_FILTERS.map((option) => (
                  <Button
                    key={option.value}
                    size="sm"
                    variant={option.value === status ? 'default' : 'outline'}
                    onClick={() => setStatus(option.value)}
                  >
                    {option.label}
                  </Button>
                ))}
                <span className="text-muted-foreground ml-1 text-xs">类型</span>
                {KIND_FILTERS.map((option) => (
                  <Button
                    key={option.value}
                    size="sm"
                    variant={option.value === kind ? 'default' : 'outline'}
                    onClick={() => setKind(option.value)}
                  >
                    {option.label}
                  </Button>
                ))}
                <span className="text-muted-foreground ml-1 text-xs">端</span>
                {PLATFORM_FILTERS.map((option) => (
                  <Button
                    key={option.value}
                    size="sm"
                    variant={option.value === platform ? 'default' : 'outline'}
                    onClick={() => setPlatform(option.value)}
                  >
                    {option.label}
                  </Button>
                ))}
                <Input
                  className="w-full sm:ml-auto sm:w-64"
                  placeholder="过滤标题与细节…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>

              {loading ? (
                <Skeleton className="h-48" />
              ) : items.length ? (
                <div className="flex flex-col gap-3">
                  {items.map((item, index) => (
                    <FeedbackCard key={item.fingerprint} item={item} sameWrapUpAsPrevious={filedUnderSameWrapUp(items, index)} />
                  ))}
                </div>
              ) : data?.items.length ? (
                // Rows exist but the keyword hid them — a different answer from "nothing was ever
                // reported", and the one that needs pointing back at the filter.
                <EmptyState icon={<Inbox />} title="没有匹配的反馈" description="换一个关键词，或者把状态切到「全部」。" />
              ) : (
                <EmptyState
                  icon={<Inbox />}
                  title="没有反馈"
                  description="Agent 在收尾时调用 report_session，把这一轮踩到的坑（UI 画错 / 平台少给了东西）一起报上来，报过的东西就落在这一页；这个筛选条件下目前是空的。怎么报见 MCP 资源 localehub://screen-sketch-guide。"
                />
              )}
            </CardContent>
          </Card>
        </>
      )}
    </>
  );
}
