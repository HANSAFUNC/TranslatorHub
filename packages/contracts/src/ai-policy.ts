import { z } from 'zod';
import { CONTROL_CATEGORIES, controlCategorySchema, isControlCategory, type ControlCategory } from './mockup-control';

/**
 * The project's standing AI translation configuration: one fixed condition per control category.
 *
 * A translator reads the same words differently depending on the control they sit on — 「确定」 on a
 * button wants the shortest word that fits, the same words in a hint want a full sentence — and a
 * project knows that about its own product. The condition is an instruction the model is given for
 * every string whose copy appears on that kind of control, in place of retyping it on every request.
 *
 * It is stored on the project (`aiPolicy.categoryConditions`) so it is a setting, not a request
 * parameter: REST AI translation, the editor's one-click button and MCP `translate_entries` all read
 * the same standing conditions, and the caller only chooses the style (register) for this run.
 *
 * The text is one line and capped like a custom style — it is pasted into a prompt, so a paragraph
 * of instructions is both a different request and a way to talk to the model from inside a field.
 */
export const AI_CONDITION_MAX = 200;

/** Per-key instruction typed in the UI page's pending translation list; capped like a condition. */
export const AI_KEY_RULE_MAX = 500;

/** Editable project-level user prompt template; capped so one field cannot become a second system prompt. */
export const AI_USER_PROMPT_MAX = 8000;

/** One model chosen for a job: the pi provider id and the model id inside it (e.g. `ctyun/glm-5.3-flash`). */
export const aiModelChoiceSchema = z
  .object({
    provider: z.string().trim().min(1).max(120),
    model: z.string().trim().min(1).max(300),
  })
  .strict();

export type AiModelChoice = z.infer<typeof aiModelChoiceSchema>;

/** One selectable model from `GET /projects/:id/ai/models`; `name` is the display label pi/gateway gave it. */
export interface AiModelOption extends AiModelChoice {
  name: string;
}

export interface AiModelList {
  models: AiModelOption[];
  /** What a request uses when the project has no model configured: the environment's PI_PROVIDER/PI_MODEL. */
  defaultModel: AiModelChoice | null;
}

export const aiPolicySchema = z
  .object({
    /** category id -> the fixed condition applied when translating copy on that control, e.g. `不超过 8 个字`. */
    categoryConditions: z.record(controlCategorySchema, z.string().max(AI_CONDITION_MAX)).optional(),
    /** Model used for AI translation (editor, one-click missing, MCP translate_entries). */
    translationModel: aiModelChoiceSchema.nullable().optional(),
    /** Model used for AI review suggestions. */
    reviewModel: aiModelChoiceSchema.nullable().optional(),
    /** Optional override for the user prompt template; must keep the {{text}} placeholder. */
    userPrompt: z.string().max(AI_USER_PROMPT_MAX).optional(),
  })
  .strict()
  .superRefine((policy, ctx) => {
    const prompt = policy.userPrompt?.trim();
    if (prompt && !prompt.includes('{{text}}')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['userPrompt'],
        message: '用户提示词必须包含 {{text}} 占位符',
      });
    }
  });

export type AiPolicy = z.infer<typeof aiPolicySchema>;

/**
 * The canonical stored form: trimmed, one line, empty entries dropped.
 *
 * Whitespace collapse matches `custom:…` styles: a condition is one sentence appended to a prompt,
 * and a newline inside it would look like the start of another instruction.
 */
export function normalizeAiPolicy(policy: AiPolicy | null | undefined): AiPolicy {
  const categoryConditions: Partial<Record<ControlCategory, string>> = {};
  for (const [category, raw] of Object.entries(policy?.categoryConditions ?? {})) {
    if (!isControlCategory(category) || typeof raw !== 'string') continue;
    const instruction = raw.replace(/\s+/g, ' ').trim().slice(0, AI_CONDITION_MAX);
    if (instruction) categoryConditions[category] = instruction;
  }
  const choice = (raw: { provider?: unknown; model?: unknown } | null | undefined): AiModelChoice | undefined => {
    if (!raw || typeof raw !== 'object') return undefined;
    const provider = typeof raw.provider === 'string' ? raw.provider.trim().slice(0, 120) : '';
    const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 300) : '';
    return provider && model ? { provider, model } : undefined;
  };
  const translationModel = choice(policy?.translationModel);
  const reviewModel = choice(policy?.reviewModel);
  const userPrompt =
    typeof policy?.userPrompt === 'string'
      ? policy.userPrompt.trim().slice(0, AI_USER_PROMPT_MAX)
      : '';
  const out: AiPolicy = {};
  if (Object.keys(categoryConditions).length) out.categoryConditions = categoryConditions;
  if (translationModel) out.translationModel = translationModel;
  if (reviewModel) out.reviewModel = reviewModel;
  if (userPrompt) out.userPrompt = userPrompt;
  return out;
}

/** Read a stored `aiPolicy` tolerantly: anything unrecognised is ignored, not an error on read. */
export function parseAiPolicy(value: unknown): AiPolicy {
  if (!value || typeof value !== 'object') return {};
  const record = value as {
    categoryConditions?: unknown;
    translationModel?: unknown;
    reviewModel?: unknown;
    userPrompt?: unknown;
  };
  const raw = record.categoryConditions;
  const categoryConditions: Partial<Record<ControlCategory, string>> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [category, instruction] of Object.entries(raw as Record<string, unknown>)) {
      if (!isControlCategory(category) || typeof instruction !== 'string') continue;
      const text = instruction.replace(/\s+/g, ' ').trim().slice(0, AI_CONDITION_MAX);
      if (text) categoryConditions[category] = text;
    }
  }
  const parsed = normalizeAiPolicy({
    ...(Object.keys(categoryConditions).length ? { categoryConditions } : {}),
    ...(record.translationModel && typeof record.translationModel === 'object'
      ? { translationModel: record.translationModel as AiModelChoice }
      : {}),
    ...(record.reviewModel && typeof record.reviewModel === 'object'
      ? { reviewModel: record.reviewModel as AiModelChoice }
      : {}),
    ...(typeof record.userPrompt === 'string' ? { userPrompt: record.userPrompt } : {}),
  });
  return parsed;
}

/**
 * The prompt lines for one string, from the categories its copy sits on.
 *
 * Ordered by the taxonomy (button, title, input …), not by the caller's list, so the same screen
 * gets the same prompt whatever order the categories were collected in. A category without a
 * configured condition contributes nothing; a key no screen shows has no categories and no lines.
 */
/**
 * One translator-typed rule for a single string, prompt-ready.
 *
 * Appended after the project's per-category conditions: both bind the model, and keeping the key next
 * to the rule lets one batch request carry different instructions for different strings.
 */
export function keyRuleConditionLine(key: string, rule: string | null | undefined): string | null {
  const trimmed = rule?.replace(/\s+/g, ' ').trim().slice(0, AI_KEY_RULE_MAX);
  return trimmed ? `For this string (${key}): ${trimmed}` : null;
}

export function categoryConditionLines(policy: AiPolicy | null | undefined, categories: readonly ControlCategory[]): string[] {
  const map = policy?.categoryConditions;
  if (!map) return [];
  const lines: string[] = [];
  for (const entry of CONTROL_CATEGORIES) {
    if (!categories.includes(entry.id)) continue;
    const instruction = map[entry.id]?.trim();
    if (instruction) lines.push(`For ${entry.id} (${entry.label}) controls: ${instruction}`);
  }
  return lines;
}
