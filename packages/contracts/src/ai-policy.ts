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

export const aiPolicySchema = z
  .object({
    /** category id -> the fixed condition applied when translating copy on that control, e.g. `不超过 8 个字`. */
    categoryConditions: z.record(controlCategorySchema, z.string().max(AI_CONDITION_MAX)).optional(),
  })
  .strict();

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
  return Object.keys(categoryConditions).length ? { categoryConditions } : {};
}

/** Read a stored `aiPolicy` tolerantly: anything unrecognised is ignored, not an error on read. */
export function parseAiPolicy(value: unknown): AiPolicy {
  if (!value || typeof value !== 'object') return {};
  const raw = (value as { categoryConditions?: unknown }).categoryConditions;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const categoryConditions: Partial<Record<ControlCategory, string>> = {};
  for (const [category, instruction] of Object.entries(raw as Record<string, unknown>)) {
    if (!isControlCategory(category) || typeof instruction !== 'string') continue;
    const text = instruction.replace(/\s+/g, ' ').trim().slice(0, AI_CONDITION_MAX);
    if (text) categoryConditions[category] = text;
  }
  return Object.keys(categoryConditions).length ? { categoryConditions } : {};
}

/**
 * The prompt lines for one string, from the categories its copy sits on.
 *
 * Ordered by the taxonomy (button, title, input …), not by the caller's list, so the same screen
 * gets the same prompt whatever order the categories were collected in. A category without a
 * configured condition contributes nothing; a key no screen shows has no categories and no lines.
 */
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
