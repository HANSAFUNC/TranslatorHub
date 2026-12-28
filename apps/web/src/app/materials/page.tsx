'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { del, fetchObjectUrl, get, post } from '@/lib/api';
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

interface MaterialDto {
  id: string;
  projectId: string;
  name: string;
  mimeType: string;
  byteSize: number;
  contentHash: string;
  sourceLocale: string;
  targetLocales: string[];
  segments: MaterialSegment[] | null;
  provider: string | null;
  translatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  imagePath: string;
}

interface ItemState {
  status: 'translating' | 'error';
  error?: unknown;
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
  return typeof error === 'string' ? error : '操作失败';
}

/** Load a stored material image through the authenticated API client. */
function MaterialThumbnail({ path, name }: { path: string; name: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;
    void (async () => {
      try {
        const next = await fetchObjectUrl(path);
        if (cancelled) {
          if (next.startsWith('blob:')) URL.revokeObjectURL(next);
          return;
        }
        created = next;
        setUrl(next);
      } catch {
        if (!cancelled) setUrl(null);
      }
    })();
    return () => {
      cancelled = true;
      if (created?.startsWith('blob:')) URL.revokeObjectURL(created);
    };
  }, [path]);
  if (!url) {
    return (
      <div className="bg-muted flex h-24 w-32 items-center justify-center rounded-md border">
        <ImageIcon className="text-muted-foreground size-6" />
      </div>
    );
  }
  return <img src={url} alt={name} className="max-h-28 w-auto max-w-48 rounded-md border object-contain" />;
}

/**
 * 素材翻译：批量上传图片，按列表展示素材、原文和各目标语言译文。
 *
 * Uploads and translation results are persisted in `material_assets`; a refresh reloads the same
 * list. No review workflow, translation memory or repository sync is involved.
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

  const [materials, setMaterials] = useState<MaterialDto[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<unknown>(null);
  const [uploading, setUploading] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [itemStates, setItemStates] = useState<Record<string, ItemState>>({});
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const loadSeq = useRef(0);

  const activeProject = project && project.id === projectId ? project : null;
  const targetLocales = useMemo(
    () =>
      (activeProject?.locales ?? [])
        .filter((locale) => locale.code !== activeProject?.sourceLocale && !locale.isSource)
        .map((locale) => locale.code),
    [activeProject],
  );
  const pendingCount = materials.filter((material) => !material.translatedAt).length;

  const loadMaterials = useCallback(async () => {
    if (!projectId) {
      setMaterials([]);
      setListLoading(false);
      return;
    }
    const seq = ++loadSeq.current;
    setListLoading(true);
    try {
      const rows = await get<MaterialDto[]>(`/projects/${projectId}/materials`);
      if (seq !== loadSeq.current) return;
      setMaterials(rows);
      setListError(null);
    } catch (err) {
      if (seq === loadSeq.current) setListError(err);
    } finally {
      if (seq === loadSeq.current) setListLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setMaterials([]);
    setItemStates({});
    setError(null);
    void loadMaterials();
  }, [loadMaterials]);

  async function chooseFiles(next: File[]): Promise<void> {
    if (!projectId || !next.length || uploading || translating) return;
    setError(null);
    setUploading(true);
    let firstError: unknown = null;
    let uploadedAny = false;
    try {
      for (const file of next) {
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
          await post<MaterialDto>(`/projects/${projectId}/materials`, { name: file.name, imageBase64: dataUrl });
          uploadedAny = true;
        } catch (err) {
          firstError ??= err;
        }
      }
      if (uploadedAny) await loadMaterials();
      if (firstError) setError(firstError);
    } finally {
      setUploading(false);
    }
  }

  async function translateAll(): Promise<void> {
    if (!projectId || translating) return;
    const targets = materials.filter((material) => !material.translatedAt);
    if (!targets.length) return;
    setError(null);
    setTranslating(true);
    try {
      for (const material of targets) {
        setItemStates((current) => ({ ...current, [material.id]: { status: 'translating' } }));
        try {
          const updated = await post<MaterialDto>(`/projects/${projectId}/materials/${material.id}/translate`, {});
          setMaterials((current) => current.map((row) => (row.id === updated.id ? updated : row)));
          setItemStates((current) => {
            const next = { ...current };
            delete next[material.id];
            return next;
          });
        } catch (err) {
          setItemStates((current) => ({
            ...current,
            [material.id]: { status: 'error', error: err },
          }));
        }
      }
    } finally {
      setTranslating(false);
    }
  }

  async function removeMaterial(id: string): Promise<void> {
    if (!projectId || translating) return;
    setError(null);
    try {
      await del(`/projects/${projectId}/materials/${id}`);
      setMaterials((current) => current.filter((material) => material.id !== id));
      setItemStates((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    } catch (err) {
      setError(err);
    }
  }

  async function clearMaterials(): Promise<void> {
    if (!projectId || translating || !materials.length) return;
    setError(null);
    try {
      for (const material of materials) {
        await del(`/projects/${projectId}/materials/${material.id}`);
      }
      setMaterials([]);
      setItemStates({});
    } catch (err) {
      setError(err);
      await loadMaterials();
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

      <ErrorAlert error={projectsError ?? detailError ?? listError} />
      <ErrorAlert error={error} onDismiss={() => setError(null)} />

      {!projectId ? (
        <EmptyState icon={<ImageIcon />} title="还没有项目" description="先创建一个项目，再上传图片素材。" />
      ) : (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">上传图片</CardTitle>
              <CardDescription>
                支持一次选择多张 PNG / JPEG / WebP 图片，单张最大 {Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)} MB；上传会保存到当前项目。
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
                      disabled={uploading || translating}
                      onClick={() => inputRef.current?.click()}
                    >
                      {uploading ? <Spinner data-icon="inline-start" /> : null}
                      {uploading ? '上传中…' : materials.length ? '继续添加图片' : '选择图片'}
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      data-material-translate
                      disabled={!pendingCount || translating || uploading || !targetLocales.length}
                      onClick={() => void translateAll()}
                    >
                      {translating ? <Spinner data-icon="inline-start" /> : <Sparkles data-icon="inline-start" />}
                      {translating ? '识别并翻译中…' : `翻译全部${pendingCount ? `（${pendingCount}）` : ''}`}
                    </Button>
                    <span className="text-muted-foreground text-xs">
                      {translating ? '正在逐张读取图片文字并翻译，请稍候…' : '上传和翻译结果会保存到当前项目，刷新页面后仍然保留。'}
                    </span>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {listLoading && !materials.length ? (
            <Skeleton className="h-40 w-full" />
          ) : materials.length ? (
            <Card data-material-results>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">素材列表（{materials.length}）</CardTitle>
                  <CardDescription>左侧为素材图片，右侧同一行展示识别出的原文和各目标语言译文；结果已保存。</CardDescription>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-material-clear-all
                  disabled={translating || uploading}
                  onClick={() => void clearMaterials()}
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
                      {materials.map((material) => {
                        const state = itemStates[material.id];
                        const isTranslating = state?.status === 'translating';
                        const failed = state?.status === 'error';
                        const translated = Boolean(material.translatedAt);
                        const segments = material.segments;
                        return (
                          <TableRow key={material.id} data-material-row={material.id}>
                            <TableCell className="max-w-64 align-top whitespace-normal">
                              <div className="flex flex-col gap-1.5">
                                <MaterialThumbnail path={material.imagePath} name={material.name} />
                                <div className="truncate text-xs font-medium" title={material.name}>
                                  {material.name}
                                </div>
                                <div className="text-muted-foreground flex flex-wrap items-center gap-1.5 text-[10px]">
                                  <span>{formatBytes(material.byteSize)}</span>
                                  {isTranslating ? (
                                    <Badge variant="info">翻译中…</Badge>
                                  ) : failed ? (
                                    <Badge variant="destructive">失败</Badge>
                                  ) : translated ? (
                                    <Badge variant="success">已完成</Badge>
                                  ) : (
                                    <Badge variant="muted">待翻译</Badge>
                                  )}
                                  {translated && segments ? <span>· {segments.length} 段</span> : null}
                                </div>
                                {failed ? (
                                  <div className="text-destructive text-xs break-words">{errorMessage(state?.error)}</div>
                                ) : null}
                              </div>
                            </TableCell>
                            <TableCell
                              className="min-w-56 align-top text-sm whitespace-pre-wrap"
                              data-material-source={material.id}
                            >
                              {translated && segments ? (
                                segments.length ? (
                                  segments.map((segment) => segment.source).join('\n')
                                ) : (
                                  <span className="text-muted-foreground italic">未识别到文字</span>
                                )
                              ) : isTranslating ? (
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
                                {translated && segments ? (
                                  segments.length ? (
                                    segments
                                      .map((segment) => segment.translations[locale] || '（无译文）')
                                      .join('\n')
                                  ) : (
                                    <span className="text-muted-foreground italic">—</span>
                                  )
                                ) : isTranslating ? (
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
                                data-material-remove={material.id}
                                disabled={translating || uploading}
                                onClick={() => void removeMaterial(material.id)}
                              >
                                移除
                              </Button>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          ) : (
            <EmptyState
              icon={<ImageIcon />}
              title="还没有素材"
              description="上传图片后会保存在当前项目，并在这里列出原文和译文。"
            />
          )}
        </div>
      )}
    </>
  );
}
