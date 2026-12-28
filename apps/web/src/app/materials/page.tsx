'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ImageIcon, Languages, Sparkles } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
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

/**
 * 素材翻译：上传一张图片，识别图上的文字并翻译成当前项目的目标语言。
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

  const [file, setFile] = useState<File | null>(null);
  const [imageBase64, setImageBase64] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<MaterialResult | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const activeProject = project && project.id === projectId ? project : null;
  const targetLocales = useMemo(
    () =>
      (activeProject?.locales ?? [])
        .filter((locale) => locale.code !== activeProject?.sourceLocale && !locale.isSource)
        .map((locale) => locale.code),
    [activeProject],
  );

  useEffect(() => {
    setFile(null);
    setImageBase64(null);
    setPreviewUrl(null);
    setResult(null);
    setError(null);
  }, [projectId]);

  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  async function chooseFile(next: File | null): Promise<void> {
    setError(null);
    setResult(null);
    if (!next) {
      setFile(null);
      setImageBase64(null);
      setPreviewUrl(null);
      return;
    }
    const typeOk = next.type ? ACCEPTED_TYPES.includes(next.type) : /\.(png|jpe?g|webp)$/i.test(next.name);
    if (!typeOk) {
      setError(new Error('只支持 PNG、JPEG、WebP 图片'));
      return;
    }
    if (next.size > MAX_MATERIAL_BYTES) {
      setError(new Error(`图片不能超过 ${Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)} MB`));
      return;
    }
    setReading(true);
    try {
      const dataUrl = await readImageAsDataUrl(next);
      setFile(next);
      setImageBase64(dataUrl);
      setPreviewUrl(URL.createObjectURL(next));
    } catch (err) {
      setError(err);
    } finally {
      setReading(false);
    }
  }

  async function translateImage(): Promise<void> {
    if (!projectId || !imageBase64 || translating) return;
    setTranslating(true);
    setError(null);
    setResult(null);
    try {
      const data = await post<MaterialResult>(`/projects/${projectId}/materials/translate-image`, {
        imageBase64,
      });
      setResult(data);
    } catch (err) {
      setError(err);
    } finally {
      setTranslating(false);
    }
  }

  if (projectsLoading && !projectId) {
    return (
      <>
        <PageHeader title="素材翻译" description="上传图片素材，识别图片里的文字并翻译成当前项目的目标语言。" />
        <Skeleton className="h-64 w-full" />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="素材翻译"
        description="上传图片素材，识别图片里的文字并翻译成当前项目的目标语言；复用项目术语库，不需要审核。"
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
                只支持 PNG / JPEG / WebP，最大 {Math.round(MAX_MATERIAL_BYTES / 1024 / 1024)} MB；图片里的文字会按原顺序识别并翻译。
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
                    accept="image/png,image/jpeg,image/webp"
                    className="sr-only"
                    onChange={(event) => {
                      const next = event.target.files?.[0] ?? null;
                      void chooseFile(next);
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
                      void chooseFile(event.dataTransfer.files?.[0] ?? null);
                    }}
                    className={cn(
                      'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center transition-colors',
                      dragOver ? 'border-primary bg-accent/40' : 'bg-muted/20',
                    )}
                  >
                    <ImageIcon className="text-muted-foreground size-8" />
                    <p className="text-muted-foreground text-sm">拖拽图片到这里，或选择一张图片</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={reading || translating}
                      onClick={() => inputRef.current?.click()}
                    >
                      {reading ? <Spinner data-icon="inline-start" /> : null}
                      {file ? '更换图片' : '选择图片'}
                    </Button>
                  </div>

                  {previewUrl ? (
                    <div className="flex flex-col gap-2" data-material-preview>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium">{file?.name}</div>
                          <div className="text-muted-foreground text-xs">{file ? formatBytes(file.size) : ''}</div>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          data-material-clear
                          disabled={translating}
                          onClick={() => void chooseFile(null)}
                        >
                          移除
                        </Button>
                      </div>
                      <img
                        src={previewUrl}
                        alt="素材预览"
                        className="max-h-96 w-auto max-w-full self-start rounded-md border object-contain"
                      />
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      data-material-translate
                      disabled={!imageBase64 || translating || reading || !targetLocales.length}
                      onClick={() => void translateImage()}
                    >
                      {translating ? <Spinner data-icon="inline-start" /> : <Sparkles data-icon="inline-start" />}
                      {translating ? '识别并翻译中…' : '翻译图片'}
                    </Button>
                    <span className="text-muted-foreground text-xs">
                      {translating ? '正在读取图片文字并翻译，请稍候…' : '结果只在当前页面展示，不写入词条，也不进入审核。'}
                    </span>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {result ? (
            <div className="flex flex-col gap-4" data-material-results>
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">识别到的原文（{result.sourceLocale}）</CardTitle>
                  <CardDescription>
                    {result.segments.length} 段文字 · 模型 {result.provider}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {result.segments.length ? (
                    <div className="flex flex-col gap-2">
                      {result.segments.map((segment, index) => (
                        <div
                          key={index}
                          data-material-source-segment
                          className="bg-muted/40 rounded-md border px-3 py-2 text-sm whitespace-pre-wrap"
                        >
                          {segment.source}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-muted-foreground text-sm">图片里没有识别到文字。</p>
                  )}
                </CardContent>
              </Card>

              {result.segments.length
                ? result.targetLocales.map((locale) => (
                    <Card key={locale} data-material-result-locale={locale}>
                      <CardHeader>
                        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                          <Languages className="size-4" />
                          {localeDisplayName(locale)}
                          <Badge variant="muted" className="font-mono text-[10px]">
                            {locale}
                          </Badge>
                        </CardTitle>
                      </CardHeader>
                      <CardContent>
                        <div className="flex flex-col gap-3">
                          {result.segments.map((segment, index) => (
                            <div key={index} data-material-translation-segment>
                              <div className="text-muted-foreground text-xs whitespace-pre-wrap">{segment.source}</div>
                              <div className="mt-0.5 text-sm font-medium break-words whitespace-pre-wrap">
                                {segment.translations[locale] || '（无译文）'}
                              </div>
                            </div>
                          ))}
                        </div>
                      </CardContent>
                    </Card>
                  ))
                : null}
            </div>
          ) : null}
        </div>
      )}
    </>
  );
}
