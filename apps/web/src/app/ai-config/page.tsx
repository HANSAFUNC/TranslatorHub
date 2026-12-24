'use client';

import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldGroup, FieldLabel, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { useSelectedProject } from '@/components/project-context';
import { useAsync } from '@/components/use-async';
import { get, patch } from '@/lib/api';
import { CONTROL_CATEGORIES } from '@localehub/contracts/mockup-control';
import { AI_CONDITION_MAX, categoryConditionLines, type AiPolicy } from '@localehub/contracts/ai-policy';
import { translationOptionsPrompt, resolveTranslationStyle } from '@localehub/contracts/translation-style';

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

interface ProjectAiPolicy {
  id: string;
  name: string;
  sourceLocale: string;
  locales?: { code: string; isSource?: boolean }[];
  aiPolicy?: { categoryConditions?: Record<string, string> } | null;
}

/**
 * AI 翻译配置: per-control-category fixed conditions, one page per selected project.
 *
 * It used to live as a card inside the project settings page; moving it under 翻译管理 puts it
 * beside the editor and review pages it affects, and the project is chosen once in the top-left
 * switcher like every other project-scoped page.
 */
export default function AiConfigPage() {
  const { projects, projectId, error: projectsError, loading: projectsLoading } = useSelectedProject();
  const [conditions, setConditions] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const { data: detail, error: detailError, loading: detailLoading, reload } = useAsync(
    () => (projectId ? get<ProjectAiPolicy>(`/projects/${projectId}`) : Promise.resolve(null)),
    [projectId],
  );
  // Switching projects must not carry the previous project's draft into the new form.
  useEffect(() => {
    setConditions(null);
    setError(null);
  }, [projectId]);

  const active = detail && detail.id === projectId ? detail : null;
  const current: Record<string, string> = conditions ?? active?.aiPolicy?.categoryConditions ?? {};

  // A live preview of what the model is sent for a string on these controls. Reuse the same
  // `translationOptionsPrompt` the provider calls, so the text here is exactly the system/user
  // message a translation request produces — style, glossary and translation memory are filled
  // per request and omitted in this example.
  const preview = (() => {
    if (!active) return null;
    const sourceLocale = active.sourceLocale;
    const targetLocale = active.locales?.find((locale) => locale.code !== sourceLocale)?.code ?? 'en-US';
    const categoryConditions = Object.fromEntries(
      Object.entries(current)
        .map(([category, condition]) => [category, condition.replace(/\s+/g, ' ').trim()] as const)
        .filter(([, condition]) => condition.length > 0),
    ) as AiPolicy['categoryConditions'];
    const conditions = categoryConditionLines(
      { categoryConditions },
      CONTROL_CATEGORIES.map((category) => category.id),
    );
    return translationOptionsPrompt({
      text: '确定',
      sourceLocale,
      targetLocale,
      count: 3,
      style: resolveTranslationStyle('default')!,
      glossary: '',
      conditions,
    });
  })();

  async function saveAiConfig() {
    if (!projectId) return;
    setBusy(true);
    setError(null);
    try {
      // Empty fields are dropped rather than stored as '', so the config holds only what the
      // reader actually set; clearing every field sends null and removes it.
      const categoryConditions = Object.fromEntries(
        Object.entries(current)
          .map(([category, condition]) => [category, condition.trim()] as const)
          .filter(([, condition]) => condition.length > 0),
      );
      await patch(`/projects/${projectId}`, {
        aiPolicy: Object.keys(categoryConditions).length ? { categoryConditions } : null,
      });
      toast.success('AI 翻译配置已保存');
      setConditions(null);
      await reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title="AI 翻译配置"
        description={
          active
            ? `当前项目：${active.name} · 按控件分类设置固定的翻译条件，AI 翻译这类控件上的文案时自动带上`
            : '按控件分类设置固定的翻译条件，AI 翻译这类控件上的文案时自动带上'
        }
      />
      <ErrorAlert error={projectsError ?? detailError} />
      <ErrorAlert error={error} onDismiss={() => setError(null)} />

      {projectsLoading || detailLoading ? (
        <Skeleton className="h-64" />
      ) : !projects.length ? (
        <EmptyState icon={<Sparkles />} title="还没有项目" description="AI 翻译配置挂在项目下，先建一个项目。" />
      ) : !active ? (
        <Skeleton className="h-64" />
      ) : (
        <>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Sparkles className="size-4" />
              翻译条件
            </CardTitle>
            <CardDescription>
              每种控件一条固定条件：一键翻译、编辑器、MCP translate_entries 翻到这类控件上的文案时都会带上（不是每次请求重述）。
              留空表示这一类不附加条件。
            </CardDescription>
          </CardHeader>
          <CardContent>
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
                      value={current[category.id] ?? ''}
                      onChange={(event) => setConditions({ ...current, [category.id]: event.target.value })}
                    />
                  </Field>
                ))}
              </FieldGroup>
            </FieldSet>
            <div className="mt-4 flex items-center gap-2">
              <Button type="button" disabled={busy || conditions === null} onClick={() => void saveAiConfig()}>
                {busy ? <Spinner data-icon="inline-start" /> : null}
                保存 AI 配置
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy || conditions === null}
                onClick={() => setConditions(null)}
              >
                还原
              </Button>
            </div>
          </CardContent>
        </Card>

        {preview ? (
          <Card data-prompt-preview>
            <CardHeader>
              <CardTitle className="text-base">提示词预览</CardTitle>
              <CardDescription>
                以当前表单里的条件、示例文案「确定」（{active?.sourceLocale} →{' '}
                {active?.locales?.find((locale) => locale.code !== active.sourceLocale)?.code ?? 'en-US'}）、默认语气与 3 条候选生成。
                实际请求还会带上本次选择的语气、项目术语库与同源翻译记忆。
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground font-mono text-xs uppercase">system</span>
                <pre className="bg-muted/50 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 font-mono text-xs">
                  {preview.system}
                </pre>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground font-mono text-xs uppercase">user</span>
                <pre className="bg-muted/50 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 font-mono text-xs">
                  {preview.user}
                </pre>
              </div>
            </CardContent>
          </Card>
        ) : null}
        </>
      )}
    </>
  );
}
