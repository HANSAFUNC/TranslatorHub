'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Copy, GitBranch, Languages, MonitorSmartphone, Plug, Settings2, Sparkles, Trash2, Users } from 'lucide-react';

import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldSet } from '@/components/ui/field';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { LocalePicker } from '@/components/locale-picker';
import { useSelectedProject } from '@/components/project-context';
import { PageHeader } from '@/components/page-header';
import { PlatformPicker } from '@/components/platform-picker';
import { StatCard } from '@/components/stat-card';
import { StatusBadge } from '@/components/status-badge';
import { timeAgo, useAsync } from '@/components/use-async';
import { del, get, patch, post } from '@/lib/api';
import { copyText } from '@/lib/clipboard';
import { canDeleteProject } from '@/lib/project-access';
import { localeDisplayName } from '@localehub/contracts/locale';
import { CONTROL_CATEGORIES } from '@localehub/contracts/mockup-control';
import { AI_CONDITION_MAX } from '@localehub/contracts/ai-policy';
import { toast } from 'sonner';

/** Placeholder examples for the AI condition fields: one hint per control kind. */
const AI_CONDITION_HINTS: Record<string, string> = {
  button: '例如：不超过 8 个字，动词开头',
  title: '例如：名词短语，不加句号',
  input: '例如：占位提示语气，不加句号',
  label: '例如：简短名词，首字母大写',
  hint: '例如：完整句子，语气友好',
  nav: '例如：不超过 4 个字',
  tabs: '例如：并列名词，长度一致',
  listItem: '例如：动宾短语，不超过 12 个字',
  badge: '例如：单个词或缩写',
  other: '例如：按原文语气',
};

interface ProjectDetail {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  sourceLocale: string;
  revision: number;
  /** The caller's effective role here — the API computes it with the same rule its guards use. */
  role: string | null;
  /** The AI translation configuration: fixed conditions per control category. */
  aiPolicy?: { categoryConditions?: Record<string, string> } | null;
  locales: { id: string; code: string; name: string; isSource: boolean; status: string }[];
  platforms: { platform: string }[];
  connections: {
    id: string;
    name: string;
    provider: string;
    lastCommit: string | null;
    lastSeenAt: string | null;
    status: string;
  }[];
}

interface SettingsForm {
  name: string;
  description: string;
  platforms: string[];
  sourceLocale: string;
}

interface ProjectDashboard {
  keys: number;
  entries: number;
  locales: number;
  openConflicts: number;
  qaIssues: number;
  byStatus: Record<string, number>;
}

export default function ProjectPage() {
  const params = useParams<{ projectId: string }>();
  const projectId = params.projectId;
  const { data: project, error, loading, reload } = useAsync(() => get<ProjectDetail>(`/projects/${projectId}`), [projectId]);
  const { reload: reloadSelectedProjects } = useSelectedProject();
  const { data: dashboard, reload: reloadDashboard } = useAsync(
    () => get<ProjectDashboard>(`/projects/${projectId}/dashboard`),
    [projectId],
  );

  const [busy, setBusy] = useState<string | null>(null);
  const [localeError, setLocaleError] = useState<unknown>(null);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [pendingLocale, setPendingLocale] = useState('');
  const [settings, setSettings] = useState<SettingsForm | null>(null);
  // null means "unchanged since load": the saved conditions are what the form shows until edited.
  const [aiConditions, setAiConditions] = useState<Record<string, string> | null>(null);
  const [aiError, setAiError] = useState<unknown>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const router = useRouter();

  const hasEntries = (dashboard?.entries ?? 0) > 0;
  // The API ranks roles (ORG_OWNER 90 > ORG_ADMIN 80 > PROJECT_MANAGER 60 …) and took the stronger of
  // the org and project roles when it reported `role`, so this is exactly "may delete". The rule
  // itself lives in `@/lib/project-access` because the project list offers the same button.
  const canDelete = canDeleteProject(project?.role);
  const fromProject: SettingsForm | null = project
    ? {
        name: project.name,
        description: project.description ?? '',
        platforms: project.platforms.map((row) => row.platform),
        sourceLocale: project.sourceLocale,
      }
    : null;
  const current: SettingsForm = settings ?? fromProject ?? { name: '', description: '', platforms: ['web'], sourceLocale: '' };
  const aiCurrent: Record<string, string> = aiConditions ?? project?.aiPolicy?.categoryConditions ?? {};

  function resetSettings() {
    setSettings(null);
    setSettingsError(null);
  }

  async function saveSettings() {
    setBusy('settings');
    setSettingsError(null);
    try {
      await patch(`/projects/${projectId}`, {
        name: current.name,
        description: current.description || null,
        platforms: current.platforms,
        // Only sent when the project is still empty; the API refuses it otherwise, and sending it
        // anyway would turn a read-only field into a failed save.
        ...(hasEntries ? {} : { sourceLocale: current.sourceLocale }),
      });
      toast.success('项目设置已保存');
      setSettings(null);
      await Promise.all([reload(), reloadDashboard(), reloadSelectedProjects()]);
    } catch (err) {
      setSettingsError(err);
    } finally {
      setBusy(null);
    }
  }

  /**
   * Save the per-category AI conditions. Empty fields are dropped rather than stored as '', so the
   * config holds only what the reader actually set; clearing every field sends null and removes it.
   */
  async function saveAiConfig() {
    setBusy('ai');
    setAiError(null);
    try {
      const categoryConditions = Object.fromEntries(
        Object.entries(aiCurrent)
          .map(([category, condition]) => [category, condition.trim()] as const)
          .filter(([, condition]) => condition.length > 0),
      );
      await patch(`/projects/${projectId}`, {
        aiPolicy: Object.keys(categoryConditions).length ? { categoryConditions } : null,
      });
      toast.success('AI 翻译配置已保存');
      setAiConditions(null);
      await reload();
    } catch (err) {
      setAiError(err);
    } finally {
      setBusy(null);
    }
  }

  /**
   * Delete the project and leave the page.
   *
   * The name is required by the API, not only by this dialog: the project's keys, translations,
   * sketches and sync history go with it and there is no undo. The repository's language files are
   * untouched — this deletes the *platform's* copy.
   */
  async function deleteProject() {
    setBusy('delete');
    setDeleteError(null);
    try {
      await del(`/projects/${projectId}?confirmName=${encodeURIComponent(deleteConfirm)}`);
      toast.success(`项目「${project?.name ?? ''}」已删除`);
      await reloadSelectedProjects();
      router.push('/projects');
    } catch (err) {
      setDeleteError(err);
    } finally {
      setBusy(null);
    }
  }

  async function addLocale() {
    if (!pendingLocale) return;
    setBusy('add');
    setLocaleError(null);
    try {
      await post(`/projects/${projectId}/locales`, { code: pendingLocale });
      toast.success(`已添加 ${pendingLocale}`);
      setPendingLocale('');
      await Promise.all([reload(), reloadDashboard()]);
    } catch (err) {
      setLocaleError(err);
    } finally {
      setBusy(null);
    }
  }

  async function removeLocale(code: string) {
    setBusy(code);
    setLocaleError(null);
    try {
      await del(`/projects/${projectId}/locales/${encodeURIComponent(code)}`);
      toast.success(`已移除 ${code}`);
      await Promise.all([reload(), reloadDashboard()]);
    } catch (err) {
      setLocaleError(err);
    } finally {
      setBusy(null);
    }
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-10 w-64" />
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <Skeleton key={index} className="h-24" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <>
      <PageHeader
        title={project?.name ?? '项目'}
        description={
          // The project id is shown because it is what every MCP tool takes as its first argument.
          // It used to be invisible: the only way to obtain it was `list_projects` over MCP or a
          // look at the URL, which is a poor answer to "what do I put in project_id".
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs">
              {project?.sourceLocale ? localeDisplayName(project.sourceLocale) : ''} · revision {project?.revision ?? 0} ·{' '}
              {project?.platforms.map((p) => p.platform).join(', ')}
            </span>
            <button
              type="button"
              className="bg-muted/60 hover:bg-muted flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px]"
              onClick={async () => {
                if (await copyText(projectId)) toast.success('已复制 project_id');
                else toast.error('复制失败：请手动选中 project_id 复制');
              }}
              aria-label="复制 project_id"
            >
              <Copy className="size-3" />
              {projectId}
            </button>
          </span>
        }
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href={`/projects/${projectId}/sync`}>
                <GitBranch data-icon="inline-start" />
                仓库同步
              </Link>
            </Button>
            <Button asChild>
              <Link href={`/projects/${projectId}/translations`}>
                <Languages data-icon="inline-start" />
                翻译编辑器
              </Link>
            </Button>
          </>
        }
      />

      <ErrorAlert error={error} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 xl:grid-cols-7">
        <StatCard label="Key" value={dashboard?.keys ?? '—'} />
        <StatCard label="翻译条目" value={dashboard?.entries ?? '—'} />
        <StatCard label="语言" value={dashboard?.locales ?? '—'} />
        <StatCard label="待审核" value={dashboard?.byStatus?.PENDING_REVIEW ?? 0} />
        <StatCard label="过期译文" value={dashboard?.byStatus?.STALE ?? 0} hint="源文变更后待重新确认" />
        <StatCard label="未解决冲突" value={dashboard?.openConflicts ?? 0} />
        <StatCard label="QA 问题" value={dashboard?.qaIssues ?? 0} />
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Languages className="size-4" />
              语言配置
            </CardTitle>
            <CardDescription>
              源语言是原文语言，其余都是目标语言。仓库里出现项目没有的语言时，导入会自动补上。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Locale</TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead className="text-right">类型</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {project?.locales.map((locale) => (
                  <TableRow key={locale.id}>
                    <TableCell className="font-mono text-xs">{locale.code}</TableCell>
                    {/* The label is derived from the code, so a language created before the labels
                        were translated (stored as `한국어`) reads the same as one created after. */}
                    <TableCell>{localeDisplayName(locale.code) || locale.name}</TableCell>
                    <TableCell className="text-right">
                      <StatusBadge status={locale.isSource ? 'APPROVED' : 'PENDING'} className={locale.isSource ? '' : 'opacity-70'} />
                    </TableCell>
                    <TableCell className="text-right">
                      {locale.isSource ? null : (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`移除 ${locale.code}`}
                          disabled={busy === locale.code}
                          onClick={() => removeLocale(locale.code)}
                        >
                          {busy === locale.code ? <Spinner /> : <Trash2 />}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>

            <ErrorAlert error={localeError} onDismiss={() => setLocaleError(null)} />

            <Separator />

            <div className="flex flex-col gap-3">
              <Field>
                <FieldLabel>添加语言</FieldLabel>
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <LocalePicker
                      value={pendingLocale}
                      onChange={setPendingLocale}
                      exclude={project?.locales.map((locale) => locale.code) ?? []}
                      placeholder="选择要添加的语言"
                    />
                  </div>
                  <Button type="button" disabled={!pendingLocale || busy === 'add'} onClick={addLocale}>
                    {busy === 'add' ? <Spinner data-icon="inline-start" /> : null}
                    添加
                  </Button>
                </div>
                <FieldDescription>
                  语言代码一旦有译文就不再改动。已存在同一语言时（例如已有 zh-CN 再添加 zh-Hans）会被拒绝，避免译文被拆到两个语言下。
                </FieldDescription>
              </Field>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Settings2 className="size-4" />
              项目设置
            </CardTitle>
            <CardDescription>名称、描述与平台。平台决定 Key 的身份，改动会影响之后的同步</CardDescription>
          </CardHeader>
          <CardContent>
            <ErrorAlert error={settingsError} onDismiss={() => setSettingsError(null)} />
            <FieldSet>
              <FieldGroup className="gap-4">
                <Field>
                  <FieldLabel htmlFor="project-name">项目名称</FieldLabel>
                  <Input id="project-name" value={current.name} onChange={(event) => setSettings({ ...current, name: event.target.value })} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="project-description">描述</FieldLabel>
                  <Textarea
                    id="project-description"
                    rows={2}
                    value={current.description}
                    onChange={(event) => setSettings({ ...current, description: event.target.value })}
                  />
                </Field>
                <Field>
                  <FieldLabel>平台</FieldLabel>
                  <PlatformPicker value={current.platforms} onChange={(platforms) => setSettings({ ...current, platforms })} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="project-source">源语言</FieldLabel>
                  <LocalePicker
                    id="project-source"
                    value={current.sourceLocale}
                    onChange={(sourceLocale) => setSettings({ ...current, sourceLocale })}
                    exclude={project?.locales.filter((locale) => !locale.isSource).map((locale) => locale.code) ?? []}
                    disabled={hasEntries}
                  />
                  <FieldDescription>
                    {hasEntries
                      ? `项目已有 ${dashboard?.entries ?? 0} 条译文，源语言是它们的依据，不能再改。`
                      : '还没有译文，可以改。一旦导入或推送了内容就固定。'}
                  </FieldDescription>
                </Field>
                <Field orientation="horizontal">
                  <Button type="button" disabled={busy === 'settings' || !current.name} onClick={saveSettings}>
                    {busy === 'settings' ? <Spinner data-icon="inline-start" /> : null}
                    保存
                  </Button>
                  <Button type="button" variant="outline" onClick={resetSettings} disabled={busy === 'settings'}>
                    还原
                  </Button>
                </Field>
              </FieldGroup>
            </FieldSet>
          </CardContent>
        </Card>

        <Card id="ai-config" className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Sparkles className="size-4" />
              AI 翻译配置
            </CardTitle>
            <CardDescription>
              按控件分类设置固定的 AI 翻译条件：AI 翻译这类控件上的文案时自动带上（一键翻译、编辑器、MCP translate_entries 都生效）。
              留空表示这一类不附加条件。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ErrorAlert error={aiError} onDismiss={() => setAiError(null)} />
            <FieldSet>
              <FieldGroup className="grid gap-3 sm:grid-cols-2">
                {CONTROL_CATEGORIES.map((category) => (
                  <Field key={category.id}>
                    <FieldLabel htmlFor={`ai-condition-${category.id}`}>
                      {category.label}{' '}
                      <span className="text-muted-foreground font-mono text-xs">{category.id}</span>
                    </FieldLabel>
                    <Input
                      id={`ai-condition-${category.id}`}
                      maxLength={AI_CONDITION_MAX}
                      placeholder={AI_CONDITION_HINTS[category.id] ?? '固定条件，可留空'}
                      value={aiCurrent[category.id] ?? ''}
                      onChange={(event) => setAiConditions({ ...aiCurrent, [category.id]: event.target.value })}
                    />
                  </Field>
                ))}
              </FieldGroup>
            </FieldSet>
            <div className="mt-4 flex items-center gap-2">
              <Button type="button" disabled={busy === 'ai' || aiConditions === null} onClick={saveAiConfig}>
                {busy === 'ai' ? <Spinner data-icon="inline-start" /> : null}
                保存 AI 配置
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy === 'ai' || aiConditions === null}
                onClick={() => {
                  setAiConditions(null);
                  setAiError(null);
                }}
              >
                还原
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Plug className="size-4" />
              仓库连接
            </CardTitle>
            <CardDescription>心跳由客户端主动上报，平台无法直接连接开发者机器</CardDescription>
          </CardHeader>
          <CardContent>
            {project?.connections.length ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>名称</TableHead>
                    <TableHead>Provider</TableHead>
                    <TableHead>commit</TableHead>
                    <TableHead className="text-right">最近心跳</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {project.connections.map((connection) => (
                    <TableRow key={connection.id}>
                      <TableCell>{connection.name}</TableCell>
                      <TableCell className="text-muted-foreground text-xs">{connection.provider}</TableCell>
                      <TableCell className="font-mono text-xs">{connection.lastCommit?.slice(0, 8) ?? '—'}</TableCell>
                      <TableCell className="text-muted-foreground text-right text-xs">{timeAgo(connection.lastSeenAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <EmptyState
                icon={<MonitorSmartphone />}
                title="尚未连接仓库"
                description="在仓库根目录运行 localehub scan，平台会自动注册连接。"
              />
            )}
          </CardContent>
        </Card>
      </div>

      <Card className="border-destructive/40 mt-4">
        <CardHeader>
          <CardTitle className="text-destructive flex items-center gap-2 text-base">
            <Trash2 className="size-4" />
            删除项目
          </CardTitle>
          <CardDescription>
            连同这个项目的 Key、译文、UI 页面和同步记录一起删除，<strong>无法撤销</strong>。仓库里的语言文件不受影响。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-muted-foreground text-sm">
            {canDelete
              ? '删除后，这个项目 id 立刻对所有 MCP Token 与 CLI 失效。'
              : '需要项目管理员（或更高的组织角色）才能删除，当前角色：' + (project?.role ?? '未知')}
          </p>
          <Button variant="destructive" disabled={!canDelete} onClick={() => { setDeleteConfirm(''); setDeleteError(null); setDeleteOpen(true); }}>
            <Trash2 />
            删除项目
          </Button>
        </CardContent>
      </Card>

      <AlertDialog open={deleteOpen} onOpenChange={(open) => { setDeleteOpen(open); if (!open) setDeleteError(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除「{project?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              这个操作无法撤销：项目里的 Key、译文、UI 页面和同步历史会一起消失。仓库里的语言文件不动。
              请输入项目名以确认。
            </AlertDialogDescription>
          </AlertDialogHeader>

          <Field>
            <FieldLabel htmlFor="delete-confirm">项目名</FieldLabel>
            <Input
              id="delete-confirm"
              value={deleteConfirm}
              autoComplete="off"
              placeholder={project?.name ?? ''}
              onChange={(event) => setDeleteConfirm(event.target.value)}
            />
            <FieldDescription>必须与项目名完全一致，删除按钮才会可用。</FieldDescription>
          </Field>

          <ErrorAlert error={deleteError} />

          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy === 'delete'}>取消</AlertDialogCancel>
            {/* A plain Button rather than AlertDialogAction: that one closes the dialog on click, so a
                refused delete would take its error message with it. */}
            <Button
              variant="destructive"
              disabled={busy === 'delete' || deleteConfirm !== (project?.name ?? '')}
              onClick={() => void deleteProject()}
            >
              {busy === 'delete' ? <Spinner /> : <Trash2 />}
              永久删除
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="size-4" />
            同步流程速查
          </CardTitle>
        </CardHeader>
        <CardContent className="text-muted-foreground flex flex-col gap-2 text-sm">
          <p>
            推送：
            <span className="text-foreground font-mono text-xs">
              scan_local_project → preview_sync → push_project_changes(confirm=true)
            </span>
          </p>
          <Separator />
          <p>
            回写：
            <span className="text-foreground font-mono text-xs">
              pull_platform_updates → preview_apply → apply_translation_updates(confirm=true)
            </span>
          </p>
          <Separator />
          <p>默认只拉取 APPROVED 译文；双边同时修改会产生冲突并等待人工决策，不会静默覆盖。</p>
        </CardContent>
      </Card>
    </>
  );
}
