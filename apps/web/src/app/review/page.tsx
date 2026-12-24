'use client';

import { useEffect, useMemo, useState } from 'react';
import { CheckCheck, Pencil, Sparkles, Undo2, Wand2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { StatusBadge } from '@/components/status-badge';
import { timeAgo, useAsync } from '@/components/use-async';
import { get, post, type TranslationListItem } from '@/lib/api';
import { useSelectedProject } from '@/components/project-context';

interface AiReviewIssue {
  code: string;
  message: string;
  severity: string;
}

/** What the panel shows for one issue: the model's Chinese message, or a Chinese sentence for known codes. */
function localizedReviewMessage(issue: AiReviewIssue): string {
  const message = issue.message?.trim();
  if (message) return message;
  if (issue.code === 'AI_UNPARSEABLE') return '模型返回的内容无法解析为审核结果';
  return `发现问题（${issue.code}）`;
}

interface AiReviewResult {
  entryId: string;
  key: string;
  locale: string;
  provider: string;
  issues: AiReviewIssue[];
  advisory: true;
}

export default function ReviewPage() {
  const { projectId: effective, error: projectsError } = useSelectedProject();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState<'APPROVE' | 'REJECT' | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiReview, setAiReview] = useState<AiReviewResult[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  /** The queue row open in the in-place editor; null when closed. Editing never leaves /review. */
  const [editing, setEditing] = useState<TranslationListItem | null>(null);
  const [draft, setDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<unknown>(null);
  const {
    data: queue,
    error: loadError,
    loading,
    reload,
  } = useAsync(
    () => (effective ? get<TranslationListItem[]>(`/projects/${effective}/reviews/queue`) : Promise.resolve([])),
    [effective],
  );
  const { data: stale, reload: reloadStale } = useAsync(
    () => (effective ? get<TranslationListItem[]>(`/projects/${effective}/translations/stale`) : Promise.resolve([])),
    [effective],
  );

  const allSelected = useMemo(() => Boolean(queue?.length) && selected.length === queue?.length, [queue, selected]);

  // A project switch invalidates the selection and the advisory panel from the old project.
  useEffect(() => {
    setSelected([]);
    setAiReview(null);
    setError(null);
    setEditing(null);
    setDraft('');
    setEditError(null);
  }, [effective]);

  /**
   * Ask the project's review model for advisory issues on the selected entries.
   *
   * The endpoint is read-only (`advisory: true`): the model never changes status, so a person still
   * has to read the suggestions and decide 通过/退回 themselves.
   */
  async function runAiReview() {
    if (!selected.length) return;
    setAiBusy(true);
    setError(null);
    try {
      const results = await post<AiReviewResult[]>(`/projects/${effective}/ai/review`, { entryIds: selected });
      setAiReview(results);
      const issues = results.reduce((total, row) => total + row.issues.length, 0);
      toast.success(
        issues
          ? `AI 审核建议：${results.length} 条译文共 ${issues} 条提示（仅供参考，需人工确认）`
          : `AI 审核建议：${results.length} 条译文未发现问题`,
      );
    } catch (err) {
      setError(err);
    } finally {
      setAiBusy(false);
    }
  }

  function openEdit(entry: TranslationListItem) {
    if (!entry.entryId) return;
    setEditing(entry);
    setDraft(entry.value ?? '');
    setEditError(null);
  }

  function closeEdit() {
    if (savingEdit) return;
    setEditing(null);
    setEditError(null);
  }

  /** Save the edit through the editor's own draft endpoint, staying on the review page. */
  async function saveEdit() {
    const entryId = editing?.entryId;
    if (!entryId) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      await post(`/projects/${effective}/translations/${entryId}/draft`, {
        value: draft,
        expectedRevision: editing.revision,
      });
      toast.success('草稿已保存（新版本已创建，历史版本保留）');
      setSelected((current) => current.filter((id) => id !== entryId));
      setEditing(null);
      await Promise.all([reload(), reloadStale()]);
    } catch (err) {
      setEditError(err);
    } finally {
      setSavingEdit(false);
    }
  }

  async function decide(decision: 'APPROVE' | 'REJECT') {
    if (!selected.length) return;
    setBusy(decision);
    setError(null);
    try {
      const result = await post<{ results: unknown[] }>(`/projects/${effective}/translations/review`, {
        entryIds: selected,
        decision,
      });
      toast.success(decision === 'APPROVE' ? `已通过 ${result.results.length} 条` : `已退回 ${result.results.length} 条`);
      setSelected([]);
      await Promise.all([reload(), reloadStale()]);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader
        title="待审核"
        description="审核通过是译文能够回写本地文件的唯一入口；AI 结果不能绕过这一步"
        actions={
          <>
            <Button
              variant="outline"
              onClick={() => void runAiReview()}
              disabled={!selected.length || busy !== null || aiBusy}
              data-ai-review
            >
              {aiBusy ? <Spinner data-icon="inline-start" /> : <Sparkles data-icon="inline-start" />}
              AI 审核建议（{selected.length}）
            </Button>
            <Button onClick={() => decide('APPROVE')} disabled={!selected.length || busy !== null}>
              {busy === 'APPROVE' ? <Spinner data-icon="inline-start" /> : <CheckCheck />}
              通过（{selected.length}）
            </Button>
            <Button variant="destructive" onClick={() => decide('REJECT')} disabled={!selected.length || busy !== null}>
              {busy === 'REJECT' ? <Spinner data-icon="inline-start" /> : <Undo2 />}
              退回
            </Button>
          </>
        }
      />

      <ErrorAlert error={loadError ?? projectsError} />
      <ErrorAlert error={error} onDismiss={() => setError(null)} />

      <Tabs defaultValue="queue">
        <TabsList>
          <TabsTrigger value="queue">审核队列 {queue?.length ? `(${queue.length})` : ''}</TabsTrigger>
          <TabsTrigger value="stale">过期译文 {stale?.length ? `(${stale.length})` : ''}</TabsTrigger>
        </TabsList>

        <TabsContent value="queue">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">等待审核的条目</CardTitle>
              <CardDescription>勾选后可批量通过或退回；批准过期译文会被拒绝并提示重新翻译</CardDescription>
            </CardHeader>
            <CardContent>
              {aiReview ? (
                <div className="mb-4 rounded-md border p-3" data-ai-review-results>
                  <div className="mb-2 flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-medium">AI 审核建议（仅供参考）</div>
                      <p className="text-muted-foreground text-xs">
                        AI 只给建议，不会改变审核状态；请人工确认后再点通过或退回。
                      </p>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => setAiReview(null)}>
                      收起
                    </Button>
                  </div>
                  <div className="flex flex-col gap-2">
                    {aiReview.map((row) => (
                      <div key={row.entryId} className="text-sm">
                        <div className="font-mono text-xs">
                          {row.key} · {row.locale}{' '}
                          <span className="text-muted-foreground">· 模型 {row.provider}</span>
                        </div>
                        {row.issues.length ? (
                          <ul className="mt-1 flex flex-col gap-1">
                            {row.issues.map((issue, index) => (
                              <li key={`${issue.code}-${index}`} className="flex flex-wrap items-center gap-1.5 text-xs">
                                <Badge
                                  variant={
                                    issue.severity === 'ERROR'
                                      ? 'destructive'
                                      : issue.severity === 'WARNING'
                                        ? 'warning'
                                        : 'info'
                                  }
                                >
                                  {issue.severity === 'ERROR' ? '错误' : issue.severity === 'WARNING' ? '警告' : '提示'}
                                </Badge>
                                <span>{localizedReviewMessage(issue)}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-muted-foreground mt-1 text-xs">模型未发现问题</p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {loading ? (
                <div className="flex flex-col gap-2">
                  {Array.from({ length: 4 }).map((_, index) => (
                    <Skeleton key={index} className="h-10" />
                  ))}
                </div>
              ) : queue?.length ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">
                        <Checkbox
                          checked={allSelected}
                          onCheckedChange={(checked) =>
                            setSelected(checked ? queue.map((entry) => entry.entryId).filter((id): id is string => Boolean(id)) : [])
                          }
                          aria-label="全选"
                        />
                      </TableHead>
                      <TableHead>Key</TableHead>
                      <TableHead>Locale</TableHead>
                      <TableHead>原文</TableHead>
                      <TableHead>译文</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">更新</TableHead>
                      <TableHead className="text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {queue.map((entry) => (
                      <TableRow key={entry.entryId}>
                        <TableCell>
                          <Checkbox
                            checked={entry.entryId !== null && selected.includes(entry.entryId)}
                            onCheckedChange={(checked) => {
                              const id = entry.entryId;
                              if (!id) return;
                              setSelected(checked ? [...selected, id] : selected.filter((value) => value !== id));
                            }}
                            aria-label={`选择 ${entry.key}`}
                          />
                        </TableCell>
                        <TableCell className="font-mono text-xs">{entry.key}</TableCell>
                        <TableCell className="font-mono text-xs">{entry.locale}</TableCell>
                        <TableCell className="text-muted-foreground max-w-56 text-xs">{entry.source}</TableCell>
                        <TableCell className="max-w-56">
                          {entry.value || <span className="text-muted-foreground">（空）</span>}
                        </TableCell>
                        <TableCell>
                          <StatusBadge status={entry.status} />
                        </TableCell>
                        <TableCell className="text-muted-foreground text-right text-xs">{timeAgo(entry.updatedAt)}</TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="outline"
                            size="sm"
                            data-review-edit
                            disabled={!entry.entryId}
                            onClick={() => openEdit(entry)}
                          >
                            <Pencil data-icon="inline-start" />
                            编辑
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : (
                <EmptyState icon={<CheckCheck />} title="审核队列为空" description="翻译人员提交审核后，条目会出现在这里。" />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="stale">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">过期译文</CardTitle>
              <CardDescription>源文在译文写完之后又变了，重新确认前默认不可回写</CardDescription>
            </CardHeader>
            <CardContent>
              {stale?.length ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Key</TableHead>
                      <TableHead>Locale</TableHead>
                      <TableHead>当前译文</TableHead>
                      <TableHead>状态</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {stale.map((entry) => (
                      <TableRow key={entry.entryId}>
                        <TableCell className="font-mono text-xs">{entry.key}</TableCell>
                        <TableCell className="font-mono text-xs">{entry.locale}</TableCell>
                        <TableCell className="max-w-72">{entry.value}</TableCell>
                        <TableCell>
                          <StatusBadge status={entry.status} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : (
                <EmptyState title="没有过期译文" description="所有译文都基于当前的源文版本。" />
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog
        open={editing !== null}
        onOpenChange={(next) => {
          if (!next) closeEdit();
        }}
      >
        <DialogContent data-review-edit-dialog className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>编辑译文</DialogTitle>
            <DialogDescription className="flex flex-wrap items-center gap-1.5">
              {editing ? (
                <>
                  <span className="font-mono text-xs">{editing.key}</span>·
                  <span className="font-mono text-xs">{editing.locale}</span>
                  <StatusBadge status={editing.status} />
                </>
              ) : null}
            </DialogDescription>
          </DialogHeader>
          {editing ? (
            <div className="flex flex-col gap-3" data-review-edit-body>
              <ErrorAlert error={editError} onDismiss={() => setEditError(null)} />
              <div className="flex flex-col gap-1">
                <Label className="text-muted-foreground text-xs">原文</Label>
                <div
                  data-review-edit-source
                  className="bg-muted/40 max-h-40 overflow-y-auto rounded-md border px-3 py-2 text-sm whitespace-pre-wrap"
                >
                  {editing.source || <span className="text-muted-foreground italic">（没有源文）</span>}
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="review-edit-value" className="text-xs">
                  译文
                </Label>
                <Textarea
                  id="review-edit-value"
                  data-review-edit-input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void saveEdit();
                  }}
                  rows={6}
                  autoFocus
                  aria-label={`${editing.key} 的译文`}
                />
                <span className="text-muted-foreground text-xs">
                  保存会写入一条 DRAFT 新版本并刷新列表（历史版本保留）；⌘/Ctrl + Enter 保存
                </span>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={savingEdit} onClick={closeEdit}>
              取消
            </Button>
            <Button
              type="button"
              data-review-edit-save
              disabled={savingEdit || !editing || draft === (editing.value ?? '')}
              onClick={() => void saveEdit()}
            >
              {savingEdit ? <Spinner data-icon="inline-start" /> : <Wand2 data-icon="inline-start" />}
              保存草稿
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
