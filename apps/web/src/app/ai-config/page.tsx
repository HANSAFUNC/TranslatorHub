'use client';

import { useEffect, useState } from 'react';
import { Cpu, RefreshCw, Sparkles } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldGroup, FieldLabel, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { useSelectedProject } from '@/components/project-context';
import { useAsync } from '@/components/use-async';
import { get, patch } from '@/lib/api';
import { CONTROL_CATEGORIES } from '@localehub/contracts/mockup-control';
import {
  AI_CONDITION_MAX,
  AI_USER_PROMPT_MAX,
  categoryConditionLines,
  type AiModelChoice,
  type AiModelList,
  type AiModelOption,
  type AiPolicy,
} from '@localehub/contracts/ai-policy';
import { isZhOrEnLocale } from '@localehub/contracts/material';
import {
  DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE,
  translationOptionsPrompt,
  resolveTranslationStyle,
} from '@localehub/contracts/translation-style';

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
  aiPolicy?: {
    categoryConditions?: Record<string, string>;
    translationModel?: AiModelChoice | null;
    reviewModel?: AiModelChoice | null;
    userPrompt?: string;
  } | null;
}

const DEFAULT_MODEL_VALUE = '__default__';
const modelValue = (choice: AiModelChoice | null | undefined): string =>
  choice ? `${choice.provider}\u0000${choice.model}` : DEFAULT_MODEL_VALUE;
const parseModelValue = (value: string): AiModelChoice | null => {
  if (!value || value === DEFAULT_MODEL_VALUE) return null;
  const [provider, model] = value.split('\u0000');
  return provider && model ? { provider, model } : null;
};
const modelOptionLabel = (model: AiModelOption): string =>
  `${model.provider} · ${model.model}${model.name && model.name !== model.model ? `（${model.name}）` : ''}`;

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
  // `undefined` means "not edited yet" (use the saved value); `null` means the reader chose the
  // environment default, which clears the field on save.
  const [translationModel, setTranslationModel] = useState<AiModelChoice | null | undefined>(undefined);
  const [reviewModel, setReviewModel] = useState<AiModelChoice | null | undefined>(undefined);
  // null means "not edited yet" (use the saved template, or the default one).
  const [userPrompt, setUserPrompt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const {
    data: detail,
    error: detailError,
    loading: detailLoading,
    reload,
  } = useAsync(
    () => (projectId ? get<ProjectAiPolicy>(`/projects/${projectId}`) : Promise.resolve(null)),
    [projectId],
  );
  const {
    data: modelData,
    error: modelsError,
    loading: modelsLoading,
    reload: reloadModels,
  } = useAsync(
    () => (projectId ? get<AiModelList>(`/projects/${projectId}/ai/models`) : Promise.resolve(null)),
    [projectId],
  );
  // Switching projects must not carry the previous project's draft into the new form.
  useEffect(() => {
    setConditions(null);
    setTranslationModel(undefined);
    setReviewModel(undefined);
    setUserPrompt(null);
    setError(null);
  }, [projectId]);

  const active = detail && detail.id === projectId ? detail : null;
  const current: Record<string, string> = conditions ?? active?.aiPolicy?.categoryConditions ?? {};
  const savedTranslationModel = active?.aiPolicy?.translationModel ?? null;
  const savedReviewModel = active?.aiPolicy?.reviewModel ?? null;
  const currentTranslationModel = translationModel === undefined ? savedTranslationModel : translationModel;
  const currentReviewModel = reviewModel === undefined ? savedReviewModel : reviewModel;
  const savedUserPrompt = active?.aiPolicy?.userPrompt ?? '';
  const currentUserPrompt = userPrompt === null ? savedUserPrompt || DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE : userPrompt;
  const previewTargetLocale =
    active?.locales?.find((locale) => locale.code !== active.sourceLocale && !isZhOrEnLocale(locale.code))?.code ??
    'ja-JP';
  const hasUnsavedChanges =
    conditions !== null || translationModel !== undefined || reviewModel !== undefined || userPrompt !== null;
  const modelOptions: AiModelOption[] = (() => {
    const options = modelData?.models ?? [];
    const extras: AiModelOption[] = [];
    for (const choice of [currentTranslationModel, currentReviewModel]) {
      if (!choice) continue;
      if (options.some((model) => model.provider === choice.provider && model.model === choice.model)) continue;
      if (extras.some((model) => model.provider === choice.provider && model.model === choice.model)) continue;
      extras.push({ ...choice, name: choice.model });
    }
    return [...options, ...extras];
  })();
  const defaultModel = modelData?.defaultModel ?? null;

  // A live preview of what the model is sent for a string on these controls. Reuse the same
  // `translationOptionsPrompt` the provider calls, so the text here is exactly the system/user
  // message a translation request produces — style, glossary and translation memory are filled
  // per request and omitted in this example.
  const preview = (() => {
    if (!active) return null;
    const sourceLocale = active.sourceLocale;
    const targetLocale = previewTargetLocale;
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
      bilingual: { chinese: '确定', english: 'Confirm' },
      userPromptTemplate: currentUserPrompt,
    });
  })();

  async function saveAiConfig() {
    if (!projectId) return;
    const trimmedUserPrompt = currentUserPrompt.trim();
    if (trimmedUserPrompt && !trimmedUserPrompt.includes('{{text}}')) {
      setError(new Error('用户提示词必须包含 {{text}} 占位符'));
      return;
    }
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
      const policy: Record<string, unknown> = {};
      if (Object.keys(categoryConditions).length) policy.categoryConditions = categoryConditions;
      if (currentTranslationModel) policy.translationModel = currentTranslationModel;
      if (currentReviewModel) policy.reviewModel = currentReviewModel;
      if (
        trimmedUserPrompt &&
        trimmedUserPrompt !== DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE.trim()
      ) {
        policy.userPrompt = trimmedUserPrompt;
      }
      await patch(`/projects/${projectId}`, { aiPolicy: Object.keys(policy).length ? policy : null });
      toast.success('AI 翻译配置已保存');
      setConditions(null);
      setTranslationModel(undefined);
      setReviewModel(undefined);
      setUserPrompt(null);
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
        <Card data-ai-models>
          <CardHeader className="flex-row items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <CardTitle className="flex items-center gap-2 text-base">
                <Cpu className="size-4" />
                模型选择
              </CardTitle>
              <CardDescription>
                给 AI 翻译和 AI 审核分别选模型；不选则跟随环境默认（PI_PROVIDER / PI_MODEL）。模型列表来自 pi 的可用目录与当前模型网关的{' '}
                <span className="font-mono text-xs">/models</span>。
              </CardDescription>
            </div>
            <Button type="button" variant="outline" size="sm" disabled={modelsLoading} onClick={() => void reloadModels()}>
              {modelsLoading ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}
              刷新模型列表
            </Button>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <ErrorAlert error={modelsError} />
            <FieldGroup className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="ai-translation-model">翻译模型</FieldLabel>
                <Select
                  value={modelValue(currentTranslationModel)}
                  onValueChange={(value) => setTranslationModel(parseModelValue(value))}
                  disabled={modelsLoading && !modelData}
                >
                  <SelectTrigger id="ai-translation-model" className="w-full">
                    <SelectValue placeholder="选择翻译模型" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={DEFAULT_MODEL_VALUE}>
                        跟随环境默认{defaultModel ? `（${defaultModel.provider} · ${defaultModel.model}）` : ''}
                      </SelectItem>
                      {modelOptions.map((model) => (
                        <SelectItem key={modelValue(model)} value={modelValue(model)}>
                          {modelOptionLabel(model)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <p className="text-muted-foreground text-xs">用于一键翻译缺失、编辑器 AI 翻译与 MCP translate_entries。</p>
              </Field>
              <Field>
                <FieldLabel htmlFor="ai-review-model">审核模型</FieldLabel>
                <Select
                  value={modelValue(currentReviewModel)}
                  onValueChange={(value) => setReviewModel(parseModelValue(value))}
                  disabled={modelsLoading && !modelData}
                >
                  <SelectTrigger id="ai-review-model" className="w-full">
                    <SelectValue placeholder="选择审核模型" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value={DEFAULT_MODEL_VALUE}>
                        跟随环境默认{defaultModel ? `（${defaultModel.provider} · ${defaultModel.model}）` : ''}
                      </SelectItem>
                      {modelOptions.map((model) => (
                        <SelectItem key={modelValue(model)} value={modelValue(model)}>
                          {modelOptionLabel(model)}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <p className="text-muted-foreground text-xs">用于 AI 审核建议（POST /ai/review）。</p>
              </Field>
            </FieldGroup>
          </CardContent>
        </Card>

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
              <Button type="button" data-ai-config-save disabled={busy || !hasUnsavedChanges} onClick={() => void saveAiConfig()}>
                {busy ? <Spinner data-icon="inline-start" /> : null}
                保存 AI 配置
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy || !hasUnsavedChanges}
                onClick={() => {
                  setConditions(null);
                  setTranslationModel(undefined);
                  setReviewModel(undefined);
                  setUserPrompt(null);
                }}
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
                以当前表单里的条件、示例文案「确定」（{active?.sourceLocale} → {previewTargetLocale}，示例中英对照
                「确定 / Confirm」）、默认语气与 3 条候选生成；中英对照仅用于中文、英文以外的目标语言。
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
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground font-mono text-xs uppercase">user 提示词（可编辑模板）</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-prompt-user-reset
                    disabled={busy || currentUserPrompt === DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE}
                    onClick={() => setUserPrompt(DEFAULT_TRANSLATION_USER_PROMPT_TEMPLATE)}
                  >
                    恢复默认
                  </Button>
                </div>
                <Textarea
                  data-prompt-user-input
                  value={currentUserPrompt}
                  onChange={(event) => setUserPrompt(event.target.value)}
                  maxLength={AI_USER_PROMPT_MAX}
                  rows={9}
                  aria-label="用户提示词模板"
                  className="min-h-44 font-mono text-xs"
                />
                <p className="text-muted-foreground text-xs">
                  可用变量：<span className="font-mono">{'{{sourceLocale}}'}</span>、
                  <span className="font-mono">{'{{targetLocale}}'}</span>、
                  <span className="font-mono">{'{{text}}'}</span>（必填）、
                  <span className="font-mono">{'{{glossary}}'}</span>、
                  <span className="font-mono">{'{{memory}}'}</span>、
                  <span className="font-mono">{'{{bilingual}}'}</span>、
                  <span className="font-mono">{'{{conditions}}'}</span>；保存后用于所有 AI 翻译（含 UI 页面待翻译队列）。
                </p>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground font-mono text-xs uppercase">user 渲染预览（示例值）</span>
                <pre className="bg-muted/50 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 font-mono text-xs">
                  {preview.user}
                </pre>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" data-prompt-save disabled={busy || !hasUnsavedChanges} onClick={() => void saveAiConfig()}>
                  {busy ? <Spinner data-icon="inline-start" /> : null}
                  保存 AI 配置
                </Button>
                <span className="text-muted-foreground text-xs">修改提示词后点击保存生效</span>
              </div>
            </CardContent>
          </Card>
        ) : null}
        </>
      )}
    </>
  );
}
