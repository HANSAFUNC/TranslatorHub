'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ImageIcon, Sparkles } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { useSelectedProject } from '@/components/project-context';
import { useAsync } from '@/components/use-async';
import { get, post } from '@/lib/api';
import { localeDisplayName } from '@localehub/contracts/locale';
import { MAX_MATERIAL_BYTES } from '@localehub/contracts/material';
import { cn } from '@/lib/utils';

interface ProjectDetail {
  id: string;
  sourceLocale: string;
  locales?: { code: string; name?: string; isSource?: boolean }[];
}

interface MaterialSegment {
  source: string;
  translations: Record<string, string>;
}

interface MaterialResult {
  sourceLocale: string;
  targetLocales: string[];
  segments: MaterialSegment[];
  provider: string;
  mimeType: string;
  byteSize: number;
}

type ItemStatus = 'pending' | 'translating' | 'done' | 'error';

interface MaterialItem {
  id: string;
  file: File;
  previewUrl: string;
  imageBase64: string;
  status: ItemStatus;
  result: MaterialResult | null;
  error: unknown;
}

const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

function readImageAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败，请重新选择'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '翻译失败';
}

function statusBadge(status: ItemStatus) {
  if (status === 'pending') return <Badge variant="muted">待翻译</Badge>;
  if (status === 'translating') return <Badge variant="info">翻译中…</Badge>;
  if (status === 'done') return <Badge variant="success">已完成</Badge>;
  return <Badge variant="destructive">失败</Badge>;
}

/**
 * 素材翻译：批量上传图片，按列表展示素材、原文和各目标语言译文。
 *
 * A one-off tool rather than a translation queue: nothing is stored, no status or review applies,
 * and the project glossary is the only project resource passed to the model.
 */
export default function MaterialsPage() {
  const { projectId, loading: projectsLoading, error: projectsError } = useSelectedProject();
  const {
    data: project,
    error: detailError,
    loading: detailLoading,
  } = useAsync(
    () => (projectId ? get<ProjectDetail>(`/projects/${projectId}`) : Promise.resolve(null)),
    [projectId],
  );

  const [items, setItems] = useState<MaterialItem[]>([]);
  const [reading, setReading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemsRef = useRef<MaterialItem[]>([]);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const activeProject = project && project.id === projectId ? project : null;
  const targetLocales = useMemo(
    () =>
      (activeProject?.locales ?? [])
        .filter((locale) => locale.code !== activeProject?.sourceLocale && !locale.isSource)
        .map((locale) => locale.code),
    [activeProject],
  );
  const translating = items.some((item) => item.status === 'translating');
  const pendingCount = items.filter((item) => item.status === 'pending' || item.status === 'error').length;

  useEffect(() => {
    itemsRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    setItems([]);
    setError(null);
  }, [projectId]);

  useEffect(
    () => () => {
      itemsRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    },
    [],
  );

  async function chooseFiles(next: File[]): Promise<void> {
    if (!next.length) return;
    setError(null);
    setReading(true);
    const accepted: MaterialItem[] = [];
    let firstError: unknown = null;
    try {
      for (const [index, file] of next.entries()) {
        const typeOk = file.type ? ACCEPTED_TYPES.includes(file.type) : /\.(png|jpe?g|webp)$/i.test(file.name);
        if (!typeOk) {
          firstError ??= new Error(`${file.name}：只支持 PNG、JPEG、WebP 图片`);
          continue;
        }
        if (file.size > MAX_MATERIAL_BYTES) {
          firstError ??= new Error(`${file.name}：图片不能超过 ${Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)} MB`);
          continue;
        }
        try {
          const dataUrl = await readImageAsDataUrl(file);
          accepted.push({
            id: `${Date.now()}-${index}-${file.name}`,
            file,
            previewUrl: URL.createObjectURL(file),
            imageBase64: dataUrl,
            status: 'pending',
            result: null,
            error: null,
          });
        } catch (err) {
          firstError ??= err;
        }
      }
      if (accepted.length) setItems((current) => [...current, ...accepted]);
      if (firstError) setError(firstError);
    } finally {
      setReading(false);
    }
  }

  function removeItem(id: string): void {
    const target = itemsRef.current.find((item) => item.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    setItems((current) => current.filter((item) => item.id !== id));
  }

  function clearItems(): void {
    itemsRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    setItems([]);
    setError(null);
  }

  async function translateAll(): Promise<void> {
    if (!projectId || translating) return;
    const targets = itemsRef.current.filter((item) => item.status === 'pending' || item.status === 'error');
    if (!targets.length) return;
    setError(null);
    for (const item of targets) {
      setItems((current) =>
        current.map((candidate) => (candidate.id === item.id ? { ...candidate, status: 'translating', error: null } : candidate)),
      );
      try {
        const data = await post<MaterialResult>(`/projects/${projectId}/materials/translate-image`, {
          imageBase64: item.imageBase64,
        });
        setItems((current) =>
          current.map((candidate) =>
            candidate.id === item.id ? { ...candidate, status: 'done', result: data, error: null } : candidate,
          ),
        );
      } catch (err) {
        setItems((current) =>
          current.map((candidate) => (candidate.id === item.id ? { ...candidate, status: 'error', error: err } : candidate)),
        );
      }
    }
  }

  if (projectsLoading && !projectId) {
    return (
      <>
        <PageHeader title="素材翻译" description="批量上传图片素材，识别图片里的文字并翻译成当前项目的目标语言。" />
        <Skeleton className="h-64 w-full" />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="素材翻译"
        description="批量上传图片素材，识别图片里的文字并翻译成当前项目的目标语言；复用项目术语库，不需要审核。"
      />

      <ErrorAlert error={projectsError ?? detailError} />
      <ErrorAlert error={error} onDismiss={() => setError(null)} />

      {!projectId ? (
        <EmptyState icon={<ImageIcon />} title="还没有项目" description="先创建一个项目，再上传图片素材。" />
      ) : (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">上传图片</CardTitle>
              <CardDescription>
                支持一次选择多张 PNG / JPEG / WebP 图片，单张最大 {Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)} MB；上传后点击「翻译全部」批量翻译。
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {detailLoading && !activeProject ? (
                <Skeleton className="h-32 w-full" />
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs" data-material-target-locales>
                    <span className="text-muted-foreground">目标语言：</span>
                    {targetLocales.length ? (
                      targetLocales.map((code) => (
                        <Badge key={code} variant="outline" className="font-mono text-[10px]">
                          {localeDisplayName(code)}
                        </Badge>
                      ))
                    ) : (
                      <span className="text-destructive">当前项目还没有目标语言，请先在项目设置里添加语言。</span>
                    )}
                  </div>

                  <input
                    ref={inputRef}
                    data-material-file
                    type="file"
                    multiple
                    accept="image/png,image/jpeg,image/webp"
                    className="sr-only"
                    onChange={(event) => {
                      void chooseFiles(Array.from(event.target.files ?? []));
                      event.target.value = '';
                    }}
                  />
                  <div
                    data-material-dropzone
                    onDragOver={(event) => {
                      event.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={(event) => {
                      event.preventDefault();
                      setDragOver(false);
                      void chooseFiles(Array.from(event.dataTransfer.files ?? []));
                    }}
                    className={cn(
                      'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center transition-colors',
                      dragOver ? 'border-primary bg-accent/40' : 'bg-muted/20',
                    )}
                  >
                    <ImageIcon className="text-muted-foreground size-8" />
                    <p className="text-muted-foreground text-sm">拖拽多张图片到这里，或选择图片</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={reading || translating}
                      onClick={() => inputRef.current?.click()}
                    >
                      {reading ? <Spinner data-icon="inline-start" /> : null}
                      {items.length ? '继续添加图片' : '选择图片'}
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      data-material-translate
                      disabled={!pendingCount || translating || reading || !targetLocales.length}
                      onClick={() => void translateAll()}
                    >
                      {translating ? <Spinner data-icon="inline-start" /> : <Sparkles data-icon="inline-start" />}
                      {translating ? '识别并翻译中…' : `翻译全部${pendingCount ? `（${pendingCount}）` : ''}`}
                    </Button>
                    <span className="text-muted-foreground text-xs">
                      {translating ? '正在逐张读取图片文字并翻译，请稍候…' : '结果只在当前页面展示，不写入词条，也不进入审核。'}
                    </span>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {items.length ? (
            <Card data-material-results>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">素材列表（{items.length}）</CardTitle>
                  <CardDescription>左侧为素材图片，右侧同一行展示识别出的原文和各目标语言译文。</CardDescription>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-material-clear-all
                  disabled={translating}
                  onClick={clearItems}
                >
                  清空列表
                </Button>
              </CardHeader>
              <CardContent className="px-0">
                <div className="overflow-x-auto">
                  <Table data-material-list>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="min-w-52">素材</TableHead>
                        <TableHead className="min-w-56">
                          原文
                          {activeProject ? (
                            <span className="text-muted-foreground ml-1 font-mono text-[10px]">{activeProject.sourceLocale}</span>
                          ) : null}
                        </TableHead>
                        {targetLocales.map((locale) => (
                          <TableHead key={locale} className="min-w-56">
                            {localeDisplayName(locale)}
                            <span className="text-muted-foreground ml-1 font-mono text-[10px]">{locale}</span>
                          </TableHead>
                        ))}
                        <TableHead className="w-20 text-right">操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {items.map((item) => (
                        <TableRow key={item.id} data-material-row={item.id}>
                          <TableCell className="max-w-64 align-top whitespace-normal">
                            <div className="flex flex-col gap-1.5">
                              <img
                                src={item.previewUrl}
                                alt={item.file.name}
                                className="max-h-28 w-auto max-w-48 rounded-md border object-contain"
                              />
                              <div className="truncate text-xs font-medium" title={item.file.name}>
                                {item.file.name}
                              </div>
                              <div className="text-muted-foreground flex flex-wrap items-center gap-1.5 text-[10px]">
                                <span>{formatBytes(item.file.size)}</span>
                                {statusBadge(item.status)}
                                {item.result ? <span>· {item.result.segments.length} 段</span> : null}
                              </div>
                              {item.status === 'error' ? (
                                <div className="text-destructive text-xs break-words">{errorMessage(item.error)}</div>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell
                            className="min-w-56 align-top text-sm whitespace-pre-wrap"
                            data-material-source={item.id}
                          >
                            {item.result ? (
                              item.result.segments.length ? (
                                item.result.segments.map((segment) => segment.source).join('\n')
                              ) : (
                                <span className="text-muted-foreground italic">未识别到文字</span>
                              )
                            ) : item.status === 'translating' ? (
                              <span className="text-muted-foreground text-xs">识别中…</span>
                            ) : (
                              <span className="text-muted-foreground text-xs">待翻译</span>
                            )}
                          </TableCell>
                          {targetLocales.map((locale) => (
                            <TableCell
                              key={locale}
                              className="min-w-56 align-top text-sm whitespace-pre-wrap"
                              data-material-translation={locale}
                            >
                              {item.result ? (
                                item.result.segments.length ? (
                                  item.result.segments
                                    .map((segment) => segment.translations[locale] || '（无译文）')
                                    .join('\n')
                                ) : (
                                  <span className="text-muted-foreground italic">—</span>
                                )
                              ) : item.status === 'translating' ? (
                                <span className="text-muted-foreground text-xs">翻译中…</span>
                              ) : (
                                <span className="text-muted-foreground text-xs">—</span>
                              )}
                            </TableCell>
                          ))}
                          <TableCell className="text-right align-top">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-material-remove={item.id}
                              disabled={item.status === 'translating'}
                              onClick={() => removeItem(item.id)}
                            >
                              移除
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          ) : null}
        </div>
      )}
    </>
  );
}
