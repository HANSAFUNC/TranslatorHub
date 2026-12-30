'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ImageIcon, ScanText, Sparkles } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { useSelectedProject } from '@/components/project-context';
import { useAsync } from '@/components/use-async';
import { del, fetchObjectUrl, get, patch, post } from '@/lib/api';
import { localeDisplayName } from '@localehub/contracts/locale';
import { MAX_MATERIAL_BYTES, isZhOrEnLocale } from '@localehub/contracts/material';
import { cn } from '@/lib/utils';

interface ProjectDetail {
  id: string;
  sourceLocale: string;
  locales?: { code: string; name?: string; isSource?: boolean }[];
}

interface MaterialSegment {
  zh: string;
  en: string;
  translations?: Record<string, string>;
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
  recognizedAt: string | null;
  translatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  imagePath: string;
}

interface ItemState {
  status: 'recognizing' | 'translating' | 'error';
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
 * 素材翻译：批量上传图片，先识别中英文并允许编辑，再以中英文为基准翻译其他目标语言。
 *
 * Uploads, recognized bases and translations are persisted in `material_assets`; a refresh reloads
 * the same list. No review workflow, translation memory or repository sync is involved.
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
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<unknown>(null);
  const [uploading, setUploading] = useState(false);
  const [recognizing, setRecognizing] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [itemStates, setItemStates] = useState<Record<string, ItemState>>({});
  const [editedIds, setEditedIds] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<MaterialSegment[] | null>(null);
  const [focusEdit, setFocusEdit] = useState<{ field: 'zh' | 'en'; index: number } | null>(null);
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
  const otherLocales = useMemo(() => targetLocales.filter((code) => !isZhOrEnLocale(code)), [targetLocales]);
  const selectedMaterials = materials.filter((material) => selectedIds.has(material.id));
  const recognizeTargets = selectedMaterials.filter((material) => !material.recognizedAt);
  const translateTargets = selectedMaterials.filter((material) => material.recognizedAt && !material.translatedAt);
  const allSelected = materials.length > 0 && selectedMaterials.length === materials.length;
  const busy = uploading || recognizing || translating || savingEdit;

  const loadMaterials = useCallback(async () => {
    if (!projectId) {
      setMaterials([]);
      setSelectedIds(new Set());
      setListLoading(false);
      return;
    }
    const seq = ++loadSeq.current;
    setListLoading(true);
    try {
      const rows = await get<MaterialDto[]>(`/projects/${projectId}/materials`);
      if (seq !== loadSeq.current) return;
      setMaterials(rows);
      setSelectedIds(new Set(rows.map((row) => row.id)));
      setListError(null);
    } catch (err) {
      if (seq === loadSeq.current) setListError(err);
    } finally {
      if (seq === loadSeq.current) setListLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setMaterials([]);
    setSelectedIds(new Set());
    setItemStates({});
    setEditedIds(new Set());
    setEditingId(null);
    setEditDraft(null);
    setFocusEdit(null);
    setError(null);
    void loadMaterials();
  }, [loadMaterials]);

  useEffect(() => {
    if (!editingId || !focusEdit) return;
    const selector = `[data-material-edit-${focusEdit.field}="${focusEdit.index}"]`;
    const input = document.querySelector<HTMLTextAreaElement>(selector);
    input?.focus();
  }, [editingId, focusEdit]);

  function toggleSelected(id: string, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleSelectAll(checked: boolean) {
    setSelectedIds(checked ? new Set(materials.map((material) => material.id)) : new Set());
  }

  async function chooseFiles(next: File[]): Promise<void> {
    if (!projectId || !next.length || busy) return;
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

  async function recognizeSelected(): Promise<void> {
    if (!projectId || recognizing || translating) return;
    const targets = materials.filter((material) => selectedIds.has(material.id) && !material.recognizedAt);
    if (!targets.length) return;
    setError(null);
    setRecognizing(true);
    try {
      for (const material of targets) {
        setItemStates((current) => ({ ...current, [material.id]: { status: 'recognizing' } }));
        try {
          const updated = await post<MaterialDto>(`/projects/${projectId}/materials/${material.id}/recognize`, {});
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
      setRecognizing(false);
    }
  }

  async function translateOne(material: MaterialDto): Promise<void> {
    if (!projectId || translating || recognizing || !material.recognizedAt || material.translatedAt) return;
    setError(null);
    setTranslating(true);
    setItemStates((current) => ({ ...current, [material.id]: { status: 'translating' } }));
    try {
      const updated = await post<MaterialDto>(`/projects/${projectId}/materials/${material.id}/translate`, {});
      setMaterials((current) => current.map((row) => (row.id === updated.id ? updated : row)));
      setEditedIds((current) => {
        if (!current.has(updated.id)) return current;
        const next = new Set(current);
        next.delete(updated.id);
        return next;
      });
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
    } finally {
      setTranslating(false);
    }
  }

  async function translateSelected(): Promise<void> {
    if (!projectId || recognizing || translating || !otherLocales.length) return;
    const targets = materials.filter(
      (material) => selectedIds.has(material.id) && material.recognizedAt && !material.translatedAt,
    );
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

  function startEdit(material: MaterialDto, field: 'zh' | 'en' = 'zh', index = 0): void {
    if (!material.recognizedAt || !material.segments || busy) return;
    if (editingId !== null && editingId !== material.id) return;
    setError(null);
    if (editingId !== material.id) {
      setEditingId(material.id);
      setEditDraft(
        material.segments.map((segment) => ({
          zh: segment.zh ?? '',
          en: segment.en ?? '',
          translations: segment.translations ?? {},
        })),
      );
    }
    setFocusEdit({ field, index });
  }

  function cancelEdit(): void {
    if (savingEdit) return;
    setEditingId(null);
    setEditDraft(null);
    setFocusEdit(null);
  }

  function updateEditDraft(index: number, field: 'zh' | 'en', value: string): void {
    setEditDraft((current) =>
      current ? current.map((segment, at) => (at === index ? { ...segment, [field]: value } : segment)) : current,
    );
  }

  async function saveEdit(materialId: string): Promise<void> {
    if (!projectId || !editDraft || savingEdit) return;
    setSavingEdit(true);
    setError(null);
    try {
      const updated = await patch<MaterialDto>(`/projects/${projectId}/materials/${materialId}/segments`, {
        segments: editDraft.map((segment) => ({ zh: segment.zh, en: segment.en })),
      });
      setMaterials((current) => current.map((row) => (row.id === updated.id ? updated : row)));
      setEditedIds((current) => new Set(current).add(updated.id));
      setEditingId(null);
      setEditDraft(null);
      setFocusEdit(null);
    } catch (err) {
      setError(err);
    } finally {
      setSavingEdit(false);
    }
  }

  async function removeMaterial(id: string): Promise<void> {
    if (!projectId || busy) return;
    setError(null);
    try {
      await del(`/projects/${projectId}/materials/${id}`);
      setMaterials((current) => current.filter((material) => material.id !== id));
      setSelectedIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      setEditedIds((current) => {
        if (!current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      if (editingId === id) {
        setEditingId(null);
        setEditDraft(null);
        setFocusEdit(null);
      }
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
    if (!projectId || busy || !materials.length) return;
    setError(null);
    try {
      for (const material of materials) {
        await del(`/projects/${projectId}/materials/${material.id}`);
      }
      setMaterials([]);
      setSelectedIds(new Set());
      setEditedIds(new Set());
      setItemStates({});
      setEditingId(null);
      setEditDraft(null);
      setFocusEdit(null);
    } catch (err) {
      setError(err);
      await loadMaterials();
    }
  }

  if (projectsLoading && !projectId) {
    return (
      <>
        <PageHeader title="素材翻译" description="批量上传图片素材，先识别中英文，再以中英文为基准翻译其他语言。" />
        <Skeleton className="h-64 w-full" />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="素材翻译"
        description="批量上传图片素材，先识别中英文并允许编辑，再以中英文为基准翻译成当前项目的其他目标语言；复用项目术语库，不需要审核。"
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
                  <div className="flex flex-col gap-1.5 text-xs" data-material-target-locales>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-muted-foreground">基准语言：</span>
                      <Badge variant="outline">中文</Badge>
                      <Badge variant="outline">English</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-muted-foreground">其他目标语言：</span>
                      {otherLocales.length ? (
                        otherLocales.map((code) => (
                          <Badge key={code} variant="outline" className="font-mono text-[10px]">
                            {localeDisplayName(code)}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-destructive">当前项目没有中文/英文以外的目标语言，无法继续翻译其他语言。</span>
                      )}
                    </div>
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
                      disabled={busy}
                      onClick={() => inputRef.current?.click()}
                    >
                      {uploading ? <Spinner data-icon="inline-start" /> : null}
                      {uploading ? '上传中…' : materials.length ? '继续添加图片' : '选择图片'}
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      data-material-recognize
                      disabled={busy || !recognizeTargets.length}
                      onClick={() => void recognizeSelected()}
                      title={
                        recognizeTargets.length
                          ? `识别已选中的 ${recognizeTargets.length} 张图片为中英文`
                          : '先勾选待识别的图片'
                      }
                    >
                      {recognizing ? <Spinner data-icon="inline-start" /> : <ScanText data-icon="inline-start" />}
                      {recognizing ? '识别中…' : `识别${recognizeTargets.length ? `（${recognizeTargets.length}）` : ''}`}
                    </Button>
                    <Button
                      type="button"
                      data-material-translate
                      disabled={busy || !translateTargets.length || !otherLocales.length}
                      onClick={() => void translateSelected()}
                      title={
                        !otherLocales.length
                          ? '项目没有中文/英文以外的目标语言'
                          : translateTargets.length
                            ? `以中英文为基准翻译已选中的 ${translateTargets.length} 张图片的其他语言`
                            : '先勾选已识别且尚未翻译其他语言的图片'
                      }
                    >
                      {translating ? <Spinner data-icon="inline-start" /> : <Sparkles data-icon="inline-start" />}
                      {translating ? '翻译中…' : `翻译${translateTargets.length ? `（${translateTargets.length}）` : ''}`}
                    </Button>
                    <span className="text-muted-foreground text-xs">
                      {translating
                        ? '正在逐张翻译其他语言，请稍候…'
                        : '先勾选素材点「识别」得到可编辑的中英文，再点「翻译」生成其他语言；上传与结果会保存到当前项目。'}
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
                  <CardDescription>
                    勾选素材后可批量识别或翻译；中英文可编辑，其他语言以中英文为基准翻译。
                  </CardDescription>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-material-clear-all
                  disabled={busy}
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
                        <TableHead className="w-10">
                          <Checkbox
                            checked={allSelected ? true : selectedMaterials.length > 0 ? 'indeterminate' : false}
                            onCheckedChange={(checked) => toggleSelectAll(checked === true)}
                            disabled={busy}
                            aria-label="全选素材"
                            data-material-select-all
                          />
                        </TableHead>
                        <TableHead className="min-w-52">素材</TableHead>
                        <TableHead className="min-w-56">中文</TableHead>
                        <TableHead className="min-w-56">English</TableHead>
                        {otherLocales.map((locale) => (
                          <TableHead key={locale} className="min-w-56">
                            {localeDisplayName(locale)}
                            <span className="text-muted-foreground ml-1 font-mono text-[10px]">{locale}</span>
                          </TableHead>
                        ))}
                        <TableHead className="min-w-28 text-right">操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {materials.map((material) => {
                        const state = itemStates[material.id];
                        const isRecognizing = state?.status === 'recognizing';
                        const isTranslating = state?.status === 'translating';
                        const failed = state?.status === 'error';
                        const recognized = Boolean(material.recognizedAt);
                        const translated = Boolean(material.translatedAt);
                        const segments = material.segments;
                        const editing = editingId === material.id && editDraft !== null;
                        return (
                          <TableRow key={material.id} data-material-row={material.id}>
                            <TableCell className="align-top">
                              <Checkbox
                                checked={selectedIds.has(material.id)}
                                onCheckedChange={(checked) => toggleSelected(material.id, checked === true)}
                                disabled={busy}
                                aria-label={`选择 ${material.name}`}
                                data-material-select={material.id}
                              />
                            </TableCell>
                            <TableCell className="max-w-64 align-top whitespace-normal">
                              <div className="flex flex-col gap-1.5">
                                <MaterialThumbnail path={material.imagePath} name={material.name} />
                                <div className="truncate text-xs font-medium" title={material.name}>
                                  {material.name}
                                </div>
                                <div className="text-muted-foreground flex flex-wrap items-center gap-1.5 text-[10px]">
                                  <span>{formatBytes(material.byteSize)}</span>
                                  {isRecognizing ? (
                                    <Badge variant="info">识别中…</Badge>
                                  ) : isTranslating ? (
                                    <Badge variant="info">翻译中…</Badge>
                                  ) : failed ? (
                                    <Badge variant="destructive">失败</Badge>
                                  ) : translated ? (
                                    <Badge variant="success">已翻译</Badge>
                                  ) : recognized ? (
                                    <Badge variant="info">已识别</Badge>
                                  ) : (
                                    <Badge variant="muted">待识别</Badge>
                                  )}
                                  {segments ? <span>· {segments.length} 段</span> : null}
                                </div>
                                {failed ? (
                                  <div className="text-destructive text-xs break-words">{errorMessage(state?.error)}</div>
                                ) : null}
                              </div>
                            </TableCell>
                            <TableCell className="min-w-56 align-top text-sm whitespace-pre-wrap" data-material-zh={material.id}>
                              {editing && editDraft ? (
                                <div className="flex flex-col gap-2">
                                  {editDraft.map((segment, index) => (
                                    <Textarea
                                      key={index}
                                      data-material-edit-zh={index}
                                      value={segment.zh}
                                      onChange={(event) => updateEditDraft(index, 'zh', event.target.value)}
                                      rows={2}
                                      className="min-h-14 text-xs"
                                      aria-label={`第 ${index + 1} 段中文`}
                                    />
                                  ))}
                                </div>
                              ) : recognized && segments ? (
                                segments.length ? (
                                  <div className="flex flex-col gap-0.5">
                                    {segments.map((segment, index) => (
                                      <button
                                        key={index}
                                        type="button"
                                        data-material-zh-segment={index}
                                        onClick={() => startEdit(material, 'zh', index)}
                                        disabled={busy || (editingId !== null && editingId !== material.id)}
                                        title="点击编辑中文"
                                        className="hover:bg-muted/60 block w-full cursor-text rounded px-1 py-0.5 text-left whitespace-pre-wrap disabled:cursor-default disabled:hover:bg-transparent"
                                      >
                                        {segment.zh || <span className="text-muted-foreground">—</span>}
                                      </button>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-muted-foreground italic">未识别到文字</span>
                                )
                              ) : isRecognizing ? (
                                <span className="text-muted-foreground text-xs">识别中…</span>
                              ) : (
                                <span className="text-muted-foreground text-xs">待识别</span>
                              )}
                            </TableCell>
                            <TableCell className="min-w-56 align-top text-sm whitespace-pre-wrap" data-material-en={material.id}>
                              {editing && editDraft ? (
                                <div className="flex flex-col gap-2">
                                  {editDraft.map((segment, index) => (
                                    <Textarea
                                      key={index}
                                      data-material-edit-en={index}
                                      value={segment.en}
                                      onChange={(event) => updateEditDraft(index, 'en', event.target.value)}
                                      rows={2}
                                      className="min-h-14 text-xs"
                                      aria-label={`第 ${index + 1} 段英文`}
                                    />
                                  ))}
                                </div>
                              ) : recognized && segments ? (
                                segments.length ? (
                                  <div className="flex flex-col gap-0.5">
                                    {segments.map((segment, index) => (
                                      <button
                                        key={index}
                                        type="button"
                                        data-material-en-segment={index}
                                        onClick={() => startEdit(material, 'en', index)}
                                        disabled={busy || (editingId !== null && editingId !== material.id)}
                                        title="点击编辑 English"
                                        className="hover:bg-muted/60 block w-full cursor-text rounded px-1 py-0.5 text-left whitespace-pre-wrap disabled:cursor-default disabled:hover:bg-transparent"
                                      >
                                        {segment.en || <span className="text-muted-foreground">—</span>}
                                      </button>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-muted-foreground italic">—</span>
                                )
                              ) : isRecognizing ? (
                                <span className="text-muted-foreground text-xs">识别中…</span>
                              ) : (
                                <span className="text-muted-foreground text-xs">待识别</span>
                              )}
                            </TableCell>
                            {otherLocales.map((locale) => (
                              <TableCell
                                key={locale}
                                className="min-w-56 align-top text-sm whitespace-pre-wrap"
                                data-material-translation={locale}
                              >
                                {translated && segments ? (
                                  segments.length ? (
                                    segments
                                      .map((segment) => segment.translations?.[locale] || '—')
                                      .join('\n')
                                  ) : (
                                    <span className="text-muted-foreground italic">—</span>
                                  )
                                ) : isTranslating ? (
                                  <span className="text-muted-foreground text-xs">翻译中…</span>
                                ) : recognized ? (
                                  <span className="text-muted-foreground text-xs">待翻译</span>
                                ) : (
                                  <span className="text-muted-foreground text-xs">—</span>
                                )}
                              </TableCell>
                            ))}
                            <TableCell className="text-right align-top whitespace-nowrap">
                              {editing ? (
                                <div className="flex flex-col items-end gap-1">
                                  <Button
                                    type="button"
                                    size="sm"
                                    data-material-edit-save={material.id}
                                    disabled={savingEdit}
                                    onClick={() => void saveEdit(material.id)}
                                  >
                                    {savingEdit ? <Spinner data-icon="inline-start" /> : null}
                                    保存
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    data-material-edit-cancel
                                    disabled={savingEdit}
                                    onClick={cancelEdit}
                                  >
                                    取消
                                  </Button>
                                </div>
                              ) : (
                                <div className="flex flex-col items-end gap-1">
                                  {recognized && !translated && segments && otherLocales.length ? (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      data-material-translate-row={material.id}
                                      disabled={busy}
                                      onClick={() => void translateOne(material)}
                                      title="以当前中英文为基准翻译其他语言"
                                    >
                                      {editedIds.has(material.id) ? '重新翻译' : '翻译'}
                                    </Button>
                                  ) : null}
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    data-material-edit={material.id}
                                    disabled={busy || editingId !== null || !recognized || !segments}
                                    onClick={() => startEdit(material)}
                                    title={recognized ? '编辑中英文' : '先识别中英文后再编辑'}
                                  >
                                    编辑
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    data-material-remove={material.id}
                                    disabled={busy}
                                    onClick={() => void removeMaterial(material.id)}
                                  >
                                    移除
                                  </Button>
                                </div>
                              )}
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
              description="上传图片后会保存在当前项目，先识别中英文，再翻译其他语言。"
            />
          )}
        </div>
      )}
    </>
  );
}
