
import { pathToFileURL } from 'node:url';
import { assertRole, type ActorContext } from '@localehub/permissions';
import {
  ErrorCode,
  LocaleHubError,
  MAX_TRANSLATION_OPTIONS,
  MIN_TRANSLATION_OPTIONS,
  Role,
  CONTROL_CATEGORY_IDS,
  baseLanguage,
  canonicalizeLocaleTag,
  categoryConditionLines,
  classifyControlCategory,
  keyRuleConditionLine,
  comparePlaceholders,
  contentHash,
  isControlCategory,
  isZhOrEnLocale,
  materialRecognizePrompt,
  materialTranslatePrompt,
  parseAiPolicy,
  parseMaterialRecognition,
  parseMaterialTranslations,
  parseTranslationBatch,
  parseTranslationOptions,
  renderTranslationUserPrompt,
  resolveTranslationStyle,
  translationBatchPrompt,
  translationOptionsPrompt,
  translationStyleIds,
  translationTopUpPrompt,
  type AiModelChoice,
  type AiModelList,
  type BilingualReference,
  type AiModelOption,
  type ControlCategory,
  type MaterialBaseSegment,
  type MaterialTranslatedSegment,
  type ResolvedTranslationStyle,
} from '@localehub/contracts';
import { emitProjectEvent } from './events';
import { resolveGlossary, termTarget } from './glossary';
import { decodeMaterialImage, materialGlossaryLines } from './materials';
import { upsertTranslation } from './translation-core';
import { markTranslationMemoryUsed, translationMemoryForTargets } from './translation-memory';
import type { PrismaClient } from '@prisma/client';
import { TenantPrisma } from '@localehub/database';
import type { Prisma as PrismaTypes } from '@localehub/database';
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A category filter for an AI translation, or null when there is none.
 *
 * Unknown ids are refused with the accepted list, the same way an unknown style is: a caller that
 * asked for `buttons` (the label) instead of `button` (the id) should learn the vocabulary rather
 * than get a translation of everything.
 */
function parseControlCategories(input: string[] | null | undefined): ControlCategory[] | null {
  if (!input || input.length === 0) return null;
  const unknown = input.filter((value) => !isControlCategory(value));
  if (unknown.length) {
    throw new LocaleHubError(
      ErrorCode.VALIDATION_ERROR,
      `Unknown control category: ${unknown.join(', ')}. Accepted: ${CONTROL_CATEGORY_IDS.join(', ')}.`,
      400,
      { accepted: [...CONTROL_CATEGORY_IDS] },
    );
  }
  return [...new Set(input as ControlCategory[])];
}

/**
 * Which control categories each key's copy appears under, according to the project's UI screens.
 *
 * A key can appear on several screens in several kinds of control; any of them counts. Keys no
 * screen shows are absent — a category filter is a statement about what is on the screens, and a
 * key nobody has drawn has no answer to be included by. Markers stored before the category column
 * existed are classified from what they carry (component, text), the same fallback the read path uses.
 */
async function controlCategoryIndex(
  tx: PrismaTypes.TransactionClient,
  projectId: string,
): Promise<Map<string, Set<ControlCategory>>> {
  const rows = await tx.screenMockupMarker.findMany({
    where: { mockup: { projectId } },
    select: { key: true, namespace: true, category: true, component: true, text: true },
  });
  const index = new Map<string, Set<ControlCategory>>();
  for (const row of rows) {
    const category = isControlCategory(row.category)
      ? row.category
      : classifyControlCategory({ component: row.component, text: row.text });
    const identity = `${row.namespace}\u0000${row.key}`;
    const set = index.get(identity) ?? new Set<ControlCategory>();
    set.add(category);
    index.set(identity, set);
  }
  return index;
}

/** Whether a key's markers include one of the wanted categories. */
function inCategories(
  index: Map<string, Set<ControlCategory>>,
  categories: readonly ControlCategory[],
  key: { key: string; namespace: string | null },
): boolean {
  const set = index.get(`${key.namespace ?? ''}\u0000${key.key}`);
  return Boolean(set && categories.some((category) => set.has(category)));
}

export interface AiProvider {
  id: string;
  translate(input: {
    text: string;
    sourceLocale: string;
    targetLocale: string;
    /**
     * The terms that apply, with the parts that change how they are obeyed.
     *
     * `caseSensitive` and `forbidden` used to be dropped here — the pair `term => translation` was all a
     * provider ever saw — which quietly turned a rule with conditions into an unconditional one.
     */
    glossary?: { term: string; translation: string; caseSensitive?: boolean; forbidden?: string[] }[];
    /** The project's fixed conditions for the control categories this string sits on. */
    conditions?: readonly string[];
    /** Same-source lines from the organisation's translation memory, offered as reference. */
    memory?: readonly string[];
    /** Chinese and English pair as parallel references for another target language. */
    bilingual?: BilingualReference | null;
    /** Project-level user prompt template override. */
    userPromptTemplate?: string | null;
  }): Promise<{ text: string; provider: string; confidence: number }>;
  /**
   * Several ways to say the same thing, in one call.
   *
   * One call rather than N: the point of offering three candidates is to see the *range*, and three
   * round trips to an agent runtime cost three times as much for a worse spread — each call would see
   * only its own idea. `translate` stays for the single-value path (the MCP tool's older shape, and the
   * fallback when a model refuses to give a list).
   */
  translateOptions(input: {
    text: string;
    sourceLocale: string;
    targetLocale: string;
    count: number;
    style: ResolvedTranslationStyle;
    glossary?: { term: string; translation: string; caseSensitive?: boolean; forbidden?: string[] }[];
    /** The project's fixed conditions for the control categories this string sits on. */
    conditions?: readonly string[];
    /** Same-source lines from the organisation's translation memory, offered as reference. */
    memory?: readonly string[];
    /** Chinese and English pair as parallel references for another target language. */
    bilingual?: BilingualReference | null;
    /** Project-level user prompt template override. */
    userPromptTemplate?: string | null;
  }): Promise<{ options: string[]; provider: string }>;
  /**
   * Translate several strings in one model call. Each item keeps its own locale, requirements,
   * memory and glossary; the returned map is keyed by the caller's item id.
   */
  translateOptionsBatch(input: {
    style: ResolvedTranslationStyle;
    /** Project-level user prompt template override, rendered per item. */
    userPromptTemplate?: string | null;
    items: {
      id: string;
      key?: string;
      text: string;
      sourceLocale: string;
      targetLocale: string;
      count: number;
      glossary?: string;
      conditions?: readonly string[];
      memory?: readonly string[];
      bilingual?: BilingualReference | null;
    }[];
  }): Promise<{ options: Record<string, string[]>; provider: string }>;
  /** Read the visible text in one image into editable Chinese and English base segments. */
  recognizeImage(input: {
    imageBase64: string;
    mimeType: string;
    glossary?: string;
  }): Promise<{ segments: MaterialBaseSegment[]; provider: string }>;
  /** Translate editable zh/en base segments into the remaining target languages in one call. */
  translateMaterialSegments(input: {
    segments: readonly MaterialBaseSegment[];
    targetLocales: readonly string[];
    glossary?: string;
  }): Promise<{ segments: MaterialTranslatedSegment[]; provider: string }>;
  review(input: { source: string; target: string; targetLocale: string }): Promise<{ issues: { code: string; message: string; severity: 'ERROR' | 'WARNING' | 'INFO' }[]; provider: string }>;
}

/**
 * A term as a provider should read it: the mapping, then the conditions that change it.
 *
 * Kept in one place because the conditions are the part that gets dropped when each provider writes its
 * own line — a case-sensitive term presented as a plain pair tells the model something untrue.
 */
export function formatGlossary(glossary: { term: string; translation: string; caseSensitive?: boolean; forbidden?: string[] }[]): string {
  return glossary
    .map((entry) => {
      const notes: string[] = [];
      if (entry.caseSensitive) notes.push('case-sensitive');
      if (entry.forbidden?.length) notes.push(`never: ${entry.forbidden.join(', ')}`);
      return `${entry.term} => ${entry.translation}${notes.length ? ` (${notes.join('; ')})` : ''}`;
    })
    .join('\n');
}

/**
 * What a provider has to be able to do.
 *
 * There is one implementation (`PiProvider`), and no registry to choose from: the others were removed
 * along with the fallback that quietly stood in for them. The interface stays because it is the seam
 * the tests use to run a provider without a model behind it.
 */
interface PiSdk {
  createAgentSession(options: Record<string, unknown>): Promise<{
    session: {
      prompt(text: string, options?: Record<string, unknown>): Promise<void>;
      getLastAssistantText(): string | undefined;
      /** The transcript, including an assistant message that stopped with an error. */
      state?: { messages?: readonly unknown[] };
      messages?: readonly unknown[];
      dispose(): void;
    };
  }>;
  ModelRuntime: {
    create(options?: Record<string, unknown>): Promise<{
      getModel(providerId: string, modelId: string): unknown;
      getProvider(providerId: string): unknown;
      registerProvider(providerId: string, config: Record<string, unknown>): void;
      getAvailable(): Promise<readonly unknown[]>;
    }>;
  };
  SessionManager: { inMemory(cwd?: string): unknown };
}

/**
 * A real dynamic `import()`, kept out of the compiler's reach.
 *
 * This package builds as CommonJS, which rewrites `await import(x)` into `require(x)` — and the pi SDK
 * is ESM with an `exports` map that defines no `require` entry, so the rewritten call is a coin flip
 * that lands heads or tails depending on the Node version. The specifier lives in a string so the
 * import stays a genuine one.
 */
const dynamicImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>;

/**
 * Where to load the SDK from.
 *
 * `PI_SDK_PATH` first, because the honest answer for most machines is "the `pi` already installed
 * globally here" rather than a second copy: the package is ~150 MB (it ships the whole terminal
 * agent), it is deliberately **not** a dependency of this workspace, and nothing in a fresh checkout
 * would install it. Pointing at the installation that already exists is both cheaper and the only
 * route that works without one.
 *
 * A directory means the package directory: `dist/index.js` is what its `exports.import` names, and
 * spelling that out here is the price of loading from a path without re-implementing Node's
 * resolution. A file path is used as given.
 */
export function piSdkSpecifier(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PI_SDK_PATH?.trim();
  if (!explicit) return '@earendil-works/pi-coding-agent';
  const entry = explicit.endsWith('.js') || explicit.endsWith('.mjs') ? explicit : join(explicit, 'dist', 'index.js');
  return pathToFileURL(entry).href;
}

/** Loads the SDK. Absence is explained where it surfaces, in `PiProvider.complete`. */
async function loadPiSdk(): Promise<PiSdk> {
  return (await dynamicImport(piSdkSpecifier())) as PiSdk;
}

/**
 * Translation and review through `pi`, the terminal agent's own SDK.
 *
 * It exists because the machine that runs the platform already has pi configured — its own providers,
 * its own credentials, its own model catalogue — so there is no second key to hand out and no second
 * bill. It needs care for the same reason: this is the one provider here that runs *a model with an
 * agent runtime behind it* rather than a bare completion, so the call is built to take its teeth out
 * first.
 *
 *   - `noTools: 'all'` — no tools at all. The string being translated is data; there is no file to read
 *     and no command to run that it should be able to talk the model into.
 *   - `expandPromptTemplates: false` — a slash-command or skill name inside a string must not be
 *     interpreted as one.
 *   - a throwaway working directory — no AGENTS.md, no project settings, nothing discovered from
 *     wherever the API happens to be running.
 *   - a deadline, and `dispose()` in a `finally`: an agent that hangs must not hold the request open.
 *
 * The SDK is an *optional* dependency, loaded on first use, so a deployment that does not choose this
 * provider neither installs an agent runtime nor pays for it at boot.
 */
/** Load pi's SDK, turning a missing optional dependency into the sentence that says what to install/point at. */
async function loadPiSdkOrThrow(load?: () => Promise<PiSdk>): Promise<PiSdk> {
  // Any loader failure becomes the same sentence: an unresolved module three frames down says
  // "MODULE_NOT_FOUND" and leaves the operator to guess which of several providers asked for it.
  return (load ?? loadPiSdk)().catch((cause: unknown) => {
    throw new LocaleHubError(
      ErrorCode.INTERNAL_ERROR,
      'The @earendil-works/pi-coding-agent SDK could not be loaded, so AI drafting is unavailable. Point ' +
        'PI_SDK_PATH at the pi installation already on this machine (its package directory, e.g. ' +
        '`$(npm root -g)/@earendil-works/pi-coding-agent`), or install it here (`pnpm install`).',
      500,
      { provider: 'pi', cause: cause instanceof Error ? cause.message : String(cause) },
    );
  });
}

export class PiProvider implements AiProvider {
  readonly id = 'pi';

  constructor(
    private readonly options: {
      /** `provider/model` as pi's catalogue names them — `gpt-61-sol` / `ctyun/glm-5.3-flash`. */
      provider?: string;
      model?: string;
      /** Where pi keeps `auth.json` / `models.json`. Defaults to pi's own (`~/.pi/agent`). */
      agentDir?: string;
      /**
       * The model's credential and endpoint, from the environment (`PI_API_KEY` / `PI_BASE_URL`).
       * They override whatever models.json / auth.json say — the operator who sets an env var is the
       * one configuring this process — and are registered in memory, never written back to pi's files.
       */
      apiKey?: string;
      baseUrl?: string;
      /**
       * The wire protocol (`anthropic-messages` / `openai-completions`…) when env defines the provider.
       * Defaults to `anthropic-messages`, the protocol this platform's model speaks.
       */
      api?: string;
      timeoutMs?: number;
      /** Injected by tests, so the missing-SDK path is exercised without uninstalling anything. */
      load?: () => Promise<PiSdk>;
    } = {},
  ) {}

  private async complete(
    system: string,
    user: string,
    images?: readonly { data: string; mimeType: string }[],
  ): Promise<string> {
    // Any loader failure becomes the same sentence: an unresolved module three frames down says
    // "MODULE_NOT_FOUND" and leaves the operator to guess which of several providers asked for it.
    const sdk = await loadPiSdkOrThrow(this.options.load);

    const { provider: providerId, model: modelId, apiKey, baseUrl } = this.options;
    // The protocol only matters when the provider has to be defined from the environment; it is
    // optional there too, defaulting to the Anthropic-messages protocol this platform's model uses.
    const api = this.options.api ?? DEFAULT_PI_API;
    const configured = Boolean(apiKey || baseUrl || this.options.api);
    if (configured && (!providerId || !modelId)) {
      throw new LocaleHubError(
        ErrorCode.INTERNAL_ERROR,
        'PI_API_KEY / PI_BASE_URL / PI_API are set but there is no model to apply them to: set PI_PROVIDER and PI_MODEL too.',
        500,
        { provider: providerId ?? null, model: modelId ?? null },
      );
    }

    const agentDir = this.options.agentDir?.trim() || undefined;
    // A directory that does not exist is not a credential store: pointing pi at it fails with EACCES
    // on `/pi-agent/auth.json` before any env credential is read. That is the normal state of a
    // server deployment with no pi agent mount and PI_AGENT_DIR still carried over from the dev env.
    const usableAgentDir = agentDir && existsSync(agentDir) ? agentDir : undefined;
    let tempAgentDir: string | null = null;
    try {
      // Credential store and catalogue paths for this call.
      //
      // With key/baseUrl coming from the environment, pi's credential files are not needed — but
      // the runtime still opens auth.json (and takes a lock beside it) at startup. Point it at a
      // throwaway writable directory so it can never fail on an unwritable or absent PI_AGENT_DIR,
      // and never writes the env key to disk. The catalogue is still read from the configured
      // PI_AGENT_DIR when it has a models.json (model metadata, reasoning flags), otherwise an
      // empty catalogue is used and the provider is defined through PI_API + PI_MODEL.
      const runtimeOptions: Record<string, unknown> = { refreshOnCreate: false };
      if (configured) {
        tempAgentDir = mkdtempSync(join(tmpdir(), 'localehub-pi-agent-'));
        const configuredModels = usableAgentDir ? join(usableAgentDir, 'models.json') : null;
        const modelsPath = configuredModels && readable(configuredModels) ? configuredModels : join(tempAgentDir, 'models.json');
        runtimeOptions.authPath = join(tempAgentDir, 'auth.json');
        runtimeOptions.modelsPath = modelsPath;
      } else if (usableAgentDir) {
        runtimeOptions.authPath = join(usableAgentDir, 'auth.json');
        runtimeOptions.modelsPath = join(usableAgentDir, 'models.json');
      }
      const runtime = await sdk.ModelRuntime.create(runtimeOptions);

      // The model credential and endpoint from the environment. Registered on the runtime before the
      // model is looked up, so it applies to this call — and never persisted: the key stays in the
      // process's environment, not copied into the mounted auth.json.
      if (providerId && configured && modelId) {
        // A provider pi's catalogue already knows (models.json) keeps its model metadata and only gets
        // the key / endpoint overridden. One it does not know is defined here: a single model named
        // by PI_MODEL, with the default protocol unless PI_API names another. This is the whole
        // configuration for an environment that has no pi agent directory to mount.
        const knownProvider = Boolean(runtime.getProvider(providerId));
        const knownModel = Boolean(runtime.getModel(providerId, modelId));
        runtime.registerProvider(providerId, {
          ...(baseUrl ? { baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...(!knownProvider || !knownModel
            ? {
                api,
                models: [
                  {
                    id: modelId,
                    name: modelId,
                    reasoning: false,
                    input: ['text', 'image'],
                    contextWindow: 128_000,
                    maxTokens: 16_384,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  },
                ],
              }
            : {}),
        });
      }

      const model =
        this.options.provider && this.options.model
          ? runtime.getModel(this.options.provider, this.options.model)
          : (await runtime.getAvailable())[0];
      if (!model) {
        throw new LocaleHubError(
          ErrorCode.INTERNAL_ERROR,
          this.options.provider && this.options.model
            ? `pi has no model ${this.options.provider}/${this.options.model}. Check \`pi list\`, models.json, or PI_BASE_URL / PI_API_KEY with PI_PROVIDER and PI_MODEL (PI_API defaults to ${DEFAULT_PI_API}).`
            : `pi has no model with usable credentials. Set PI_PROVIDER and PI_MODEL (and PI_API_KEY / PI_BASE_URL for an endpoint from the environment; PI_API defaults to ${DEFAULT_PI_API}), or run \`pi auth login\`.`,
          502,
        );
      }

      // A directory with nothing in it, so no project resource can reach the model.
      const cwd = mkdtempSync(join(tmpdir(), 'localehub-pi-'));
      try {
        const { session } = await sdk.createAgentSession({
          cwd,
          model,
          modelRuntime: runtime,
          noTools: 'all',
          sessionManager: sdk.SessionManager.inMemory(cwd),
        });
        try {
          await withDeadline(
            session.prompt(`${system}\n\n${user}`, {
              expandPromptTemplates: false,
              ...(images?.length
                ? {
                    images: images.map((image) => ({
                      type: 'image' as const,
                      data: image.data,
                      mimeType: image.mimeType,
                    })),
                  }
                : {}),
            }),
            this.options.timeoutMs ?? 90_000,
          );
          // An API error does not reject `prompt`: the agent runtime records an assistant message with
          // `stopReason: 'error'` and an `errorMessage` (a 401 invalid token, a rate limit, a bad
          // endpoint). Reading only the text left that as an empty answer — which surfaced as 「AI 没有
          // 返回译文（这条 Key 可能还没有原文）」 instead of naming what the model actually said.
          const transcript = session.state?.messages ?? session.messages ?? [];
          let lastAssistant: { stopReason?: unknown; errorMessage?: unknown } | undefined;
          for (let index = transcript.length - 1; index >= 0; index -= 1) {
            const message = transcript[index] as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | null;
            if (message && typeof message === 'object' && message.role === 'assistant') {
              lastAssistant = message;
              break;
            }
          }
          const errorMessage = typeof lastAssistant?.errorMessage === 'string' ? lastAssistant.errorMessage.trim() : '';
          if (lastAssistant?.stopReason === 'error' || errorMessage) {
            const rawDetail = errorMessage.replace(/\s+/g, ' ').slice(0, 500) || 'provider returned an error without a message';
            // pi's OpenAI-compatible client raises this when the stream closes without any
            // `finish_reason` chunk. The usual cause is not the model but the URL: a baseUrl missing
            // its API path (e.g. `/v1`) lands on the gateway's HTML dashboard, which is a 200 with no
            // SSE events. Name that here, where the caller sees the failure.
            const detail = /stream ended without finish_reason/i.test(rawDetail)
              ? `${rawDetail} — the endpoint did not return an OpenAI-compatible SSE stream: check that PI_BASE_URL includes the API path (often /v1), and that PI_API matches the endpoint (anthropic-messages vs openai-completions)`
              : rawDetail;
            throw new LocaleHubError(
              ErrorCode.INTERNAL_ERROR,
              `The AI model did not answer: ${detail}`,
              502,
              { provider: 'pi', stopReason: typeof lastAssistant?.stopReason === 'string' ? lastAssistant.stopReason : 'error' },
            );
          }
          return (session.getLastAssistantText() ?? '').trim();
        } finally {
          session.dispose();
        }
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    } finally {
      if (tempAgentDir) rmSync(tempAgentDir, { recursive: true, force: true });
    }
  }

  async translate(input: {
    text: string;
    sourceLocale: string;
    targetLocale: string;
    glossary?: { term: string; translation: string; caseSensitive?: boolean; forbidden?: string[] }[];
    conditions?: readonly string[];
    memory?: readonly string[];
    bilingual?: BilingualReference | null;
    userPromptTemplate?: string | null;
  }) {
    const glossary = formatGlossary(input.glossary ?? []);
    const userPrompt = input.userPromptTemplate?.trim()
      ? renderTranslationUserPrompt(input.userPromptTemplate, {
          text: input.text,
          sourceLocale: input.sourceLocale,
          targetLocale: input.targetLocale,
          count: 1,
          style: null,
          glossary,
          conditions: input.conditions,
          memory: input.memory,
          bilingual: input.bilingual,
        })
      : `Source (${input.sourceLocale}) -> Target (${input.targetLocale})\n${glossary ? `Glossary:\n${glossary}\n` : ''}${
          input.bilingual
            ? `Bilingual reference (Chinese / English):\nChinese: ${input.bilingual.chinese}\nEnglish: ${input.bilingual.english}\n`
            : ''
        }\n${input.text}`;
    const text = await this.complete(
      'You are a professional software localisation engine. Return only the translated string, preserving every placeholder and markup token exactly.' +
        (input.bilingual
          ? ' Use both the Chinese and English reference texts as the basis for the translation; keep their shared meaning and prefer the glossary terminology when they differ in wording.'
          : '') +
        (input.conditions?.length ? ` Requirements: ${input.conditions.join(' ')}` : '') +
        (input.memory?.length ? ` Translation memory (previously approved; prefer when it fits): ${input.memory.join(' | ')}` : ''),
      userPrompt,
    );
    return { text, provider: this.id, confidence: 0.75 };
  }

  /**
   * Several candidates, in one round trip — and a second one only when the first came back short.
   *
   * Two things a model does make one call insufficient: it answers in prose instead of the JSON array it
   * was asked for, and it repeats itself. `parseTranslationOptions` handles the first and drops repeats
   * and any candidate that lost a placeholder; whatever survives is compared against the number wanted,
   * and only a shortfall buys a second call that names what was already offered. Never more than two
   * calls: a third would be spending a request on a model that has already said what it has.
   */
  async translateOptions(input: {
    text: string;
    sourceLocale: string;
    targetLocale: string;
    count: number;
    style: ResolvedTranslationStyle;
    glossary?: { term: string; translation: string; caseSensitive?: boolean; forbidden?: string[] }[];
    conditions?: readonly string[];
    memory?: readonly string[];
    bilingual?: BilingualReference | null;
    userPromptTemplate?: string | null;
  }): Promise<{ options: string[]; provider: string }> {
    const glossary = formatGlossary(input.glossary ?? []);
    const ask = { ...input, glossary };
    const first = translationOptionsPrompt(ask);
    const raw = await this.complete(first.system, first.user);
    // Ask for one more than wanted: a dropped variant (a lost placeholder, a repeat) must not leave the
    // caller with fewer than they asked for to choose between.
    let options = parseTranslationOptions(raw, Math.min(input.count + 1, MAX_TRANSLATION_OPTIONS), input.text);
    if (options.length < input.count) {
      const topUp = translationTopUpPrompt({ ...ask, already: options });
      const more = await this.complete(topUp.system, topUp.user);
      const merged = [...options];
      for (const candidate of parseTranslationOptions(more, MAX_TRANSLATION_OPTIONS, input.text)) {
        if (!merged.includes(candidate)) merged.push(candidate);
        if (merged.length >= input.count) break;
      }
      options = merged;
    }
    if (!options.length) {
      // A model that will not produce a list can still produce one value; a caller with one candidate is
      // better served than by an error that hides the translation it did manage to write.
      const single = await this.translate({
        text: input.text,
        sourceLocale: input.sourceLocale,
        targetLocale: input.targetLocale,
        glossary: input.glossary,
        conditions: input.conditions,
        memory: input.memory,
        bilingual: input.bilingual,
        userPromptTemplate: input.userPromptTemplate,
      });
      if (single.text) options = [single.text];
    }
    return { options: options.slice(0, Math.min(input.count, MAX_TRANSLATION_OPTIONS)), provider: this.id };
  }

  async translateOptionsBatch(input: {
    style: ResolvedTranslationStyle;
    userPromptTemplate?: string | null;
    items: {
      id: string;
      key?: string;
      text: string;
      sourceLocale: string;
      targetLocale: string;
      count: number;
      glossary?: string;
      conditions?: readonly string[];
      memory?: readonly string[];
      bilingual?: BilingualReference | null;
    }[];
  }): Promise<{ options: Record<string, string[]>; provider: string }> {
    if (!input.items.length) return { options: {}, provider: this.id };
    const prompt = translationBatchPrompt({
      style: input.style,
      userPromptTemplate: input.userPromptTemplate,
      items: input.items.map((item) => ({
        id: item.id,
        key: item.key,
        sourceLocale: item.sourceLocale,
        targetLocale: item.targetLocale,
        source: item.text,
        count: item.count,
        glossary: item.glossary,
        conditions: item.conditions,
        memory: item.memory,
        bilingual: item.bilingual,
      })),
    });
    const raw = await this.complete(prompt.system, prompt.user);
    const options = parseTranslationBatch(raw, input.items);
    if (!Object.keys(options).length) {
      throw new LocaleHubError(
        ErrorCode.INTERNAL_ERROR,
        `AI batch translation returned no parseable result: ${raw.slice(0, 200)}`,
        502,
      );
    }
    return { options, provider: this.id };
  }

  async recognizeImage(input: {
    imageBase64: string;
    mimeType: string;
    glossary?: string;
  }): Promise<{ segments: MaterialBaseSegment[]; provider: string }> {
    const prompt = materialRecognizePrompt({ glossary: input.glossary });
    const raw = await this.complete(prompt.system, prompt.user, [
      { data: input.imageBase64, mimeType: input.mimeType },
    ]);
    const segments = parseMaterialRecognition(raw);
    if (segments === null) {
      throw new LocaleHubError(
        ErrorCode.INTERNAL_ERROR,
        `AI 返回的图片识别结果无法解析：${raw.slice(0, 200)}`,
        502,
      );
    }
    return { segments, provider: this.id };
  }

  async translateMaterialSegments(input: {
    segments: readonly MaterialBaseSegment[];
    targetLocales: readonly string[];
    glossary?: string;
  }): Promise<{ segments: MaterialTranslatedSegment[]; provider: string }> {
    if (!input.segments.length) return { segments: [], provider: this.id };
    const prompt = materialTranslatePrompt({
      segments: input.segments,
      targetLocales: input.targetLocales,
      glossary: input.glossary,
    });
    const raw = await this.complete(prompt.system, prompt.user);
    const segments = parseMaterialTranslations(raw, input.segments, input.targetLocales);
    if (segments === null) {
      throw new LocaleHubError(
        ErrorCode.INTERNAL_ERROR,
        `AI 返回的其他语言译文无法解析：${raw.slice(0, 200)}`,
        502,
      );
    }
    return { segments, provider: this.id };
  }

  async review(input: { source: string; target: string; targetLocale: string }) {
    const raw = await this.complete(
      'You review software translations. Reply with JSON only: ' +
        '{"issues":[{"code":"...","message":"...","severity":"ERROR|WARNING|INFO"}]}. ' +
        'Write every message in Simplified Chinese (简体中文), concise and actionable — quote the offending wording when useful. ' +
        'code is a short uppercase identifier; severity is ERROR (must fix), WARNING or INFO.',
      `Source: ${input.source}\nTarget (${input.targetLocale}): ${input.target}`,
    );
    try {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      const parsed = JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw) as {
        issues: { code: string; message: string; severity: 'ERROR' | 'WARNING' | 'INFO' }[];
      };
      return { issues: parsed.issues ?? [], provider: this.id };
    } catch {
      // A model that answered in prose is not a review. Said plainly rather than thrown as a parse error.
      return {
        issues: [{ code: 'AI_UNPARSEABLE', message: `模型返回的内容无法解析为审核结果：${raw.slice(0, 500)}`, severity: 'INFO' as const }],
        provider: this.id,
      };
    }
  }
}

/** Rejects rather than letting an agent run hold a request open forever. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new LocaleHubError(ErrorCode.INTERNAL_ERROR, `pi did not answer within ${ms} ms`, 504)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * The provider.
 *
 * There is one. `anthropic`, `ollama` and the offline `heuristic` were removed rather than kept as
 * options: the platform runs on a machine that already has `pi` configured, so a second key to hand
 * out and a second bill to explain bought nothing — and the heuristic in particular was worse than
 * nothing, because a "translation" that returns the source text with the glossary substituted looks
 * like output. A deployment without `pi` now gets an error naming what is missing, which is the
 * honest answer to "why is nothing translated".
 *
 * `kind` survives for the request-level override; anything but `pi` is refused by name rather than
 * quietly served by a different model.
 */
/**
 * The model this process calls, from the environment.
 *
 * `PI_PROVIDER` and `PI_MODEL` named the catalogue entry; `PI_API_KEY` and `PI_BASE_URL` let a
 * deployment hand over the credential and endpoint without a pi agent directory to mount. When no
 * models.json defines the provider, the platform defines it from these values; `PI_API` names the
 * wire protocol for that and defaults to `anthropic-messages`. `_FILE` variants follow the platform's
 * secret convention (`PI_API_KEY_FILE=/run/secrets/pi_api_key`).
 */
/** The protocol used when PI_API is unset and the provider has to be defined from the environment. */
export const DEFAULT_PI_API = 'anthropic-messages';

export function piModelEnv(env: NodeJS.ProcessEnv = process.env): {
  provider?: string;
  model?: string;
  agentDir?: string;
  apiKey?: string;
  baseUrl?: string;
  api?: string;
  timeoutMs?: number;
} {
  return {
    provider: env.PI_PROVIDER?.trim() || undefined,
    model: env.PI_MODEL?.trim() || undefined,
    agentDir: env.PI_AGENT_DIR?.trim() || undefined,
    apiKey: envSecret('PI_API_KEY', env),
    baseUrl: env.PI_BASE_URL?.trim().replace(/\/+$/, '') || undefined,
    api: env.PI_API?.trim() || undefined,
    ...(env.PI_TIMEOUT_MS ? { timeoutMs: Number(env.PI_TIMEOUT_MS) } : {}),
  };
}

/** Whether a path exists and this process may read it. */
function readable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** A secret from `<NAME>` or from the file named by `<NAME>_FILE` (spec §13.3). */
function envSecret(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = env[`${name}_FILE`]?.trim();
  if (file) {
    if (!existsSync(file)) {
      throw new LocaleHubError(ErrorCode.INTERNAL_ERROR, `${name}_FILE points at ${file}, which does not exist.`, 500);
    }
    return readFileSync(file, 'utf8').trim() || undefined;
  }
  return env[name]?.trim() || undefined;
}

export function createProvider(kind?: string, modelChoice?: AiModelChoice | null): AiProvider {
  const requested = kind ?? 'pi';
  if (requested !== 'pi') {
    throw new LocaleHubError(
      ErrorCode.VALIDATION_ERROR,
      `Unknown AI provider "${requested}": pi is the only one this platform has.`,
      400,
      { provider: requested },
    );
  }
  const env = piModelEnv();
  if (!modelChoice) return new PiProvider(env);
  // A selected model names its own provider. The environment's PI_API_KEY / PI_BASE_URL / PI_API
  // belong to the env-configured provider; when the chosen model is another provider from the pi
  // catalogue (its own credentials), do not overwrite that provider's endpoint with ours.
  const useEnvEndpoint = Boolean(env.provider) && env.provider === modelChoice.provider;
  return new PiProvider({
    ...(useEnvEndpoint ? env : { agentDir: env.agentDir, timeoutMs: env.timeoutMs }),
    provider: modelChoice.provider,
    model: modelChoice.model,
  });
}

/** The URL a provider's "list models" endpoint lives at, derived from its base URL and wire protocol. */
function gatewayModelsUrl(baseUrl: string, api: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (api.startsWith('anthropic')) return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
  return `${base}/models`;
}

/**
 * Ask the configured model gateway for its model list (OpenAI-compatible `/models`, Anthropic `/v1/models`).
 * Best-effort: a gateway without that endpoint or a network hiccup returns an empty list rather than
 * taking down the configuration page — the env model itself is always listed by the caller.
 */
async function fetchGatewayModels(baseUrl: string, apiKey: string, api: string): Promise<{ model: string; name: string }[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const anthropic = api.startsWith('anthropic');
    const response = await fetch(gatewayModelsUrl(baseUrl, api), {
      headers: anthropic
        ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const payload = (await response.json()) as unknown;
    const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    const raw = Array.isArray(payload)
      ? payload
      : Array.isArray(record.data)
        ? record.data
        : Array.isArray(record.models)
          ? record.models
          : [];
    const out: { model: string; name: string }[] = [];
    for (const item of raw) {
      if (typeof item === 'string') {
        if (item.trim()) out.push({ model: item.trim(), name: item.trim() });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const entry = item as { id?: unknown; name?: unknown; display_name?: unknown };
      const model = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!model) continue;
      const label = [entry.display_name, entry.name].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      out.push({ model, name: label?.trim() ?? model });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The models this deployment can use, for the project's AI configuration page.
 *
 * Combines pi's own available catalogue (models.json / built-in providers with credentials) with
 * the env-configured gateway's published model list — an env-only deployment defines exactly one
 * model at boot, so without the gateway query there would be nothing to choose between. Returns
 * `{ models, defaultModel }`; the default is the environment's PI_PROVIDER / PI_MODEL.
 */
export async function listAiModels(options: { load?: () => Promise<PiSdk> } = {}): Promise<AiModelList> {
  const env = piModelEnv();
  const sdk = await loadPiSdkOrThrow(options.load);
  const configured = Boolean(env.apiKey || env.baseUrl || env.api);
  const usableAgentDir = env.agentDir && existsSync(env.agentDir) ? env.agentDir : undefined;
  let tempAgentDir: string | null = null;
  try {
    const runtimeOptions: Record<string, unknown> = { refreshOnCreate: false };
    if (configured) {
      tempAgentDir = mkdtempSync(join(tmpdir(), 'localehub-pi-agent-'));
      const configuredModels = usableAgentDir ? join(usableAgentDir, 'models.json') : null;
      runtimeOptions.authPath = join(tempAgentDir, 'auth.json');
      runtimeOptions.modelsPath = configuredModels && readable(configuredModels) ? configuredModels : join(tempAgentDir, 'models.json');
    } else if (usableAgentDir) {
      runtimeOptions.authPath = join(usableAgentDir, 'auth.json');
      runtimeOptions.modelsPath = join(usableAgentDir, 'models.json');
    }
    const runtime = await sdk.ModelRuntime.create(runtimeOptions);
    const options = new Map<string, AiModelOption>();
    const add = (provider: unknown, model: unknown, name?: unknown) => {
      if (typeof provider !== 'string' || typeof model !== 'string') return;
      const p = provider.trim();
      const m = model.trim();
      if (!p || !m) return;
      const key = `${p}\u0000${m}`;
      if (options.has(key)) return;
      const label = typeof name === 'string' && name.trim() ? name.trim() : m;
      options.set(key, { provider: p, model: m, name: label });
    };
    let available: readonly unknown[] = [];
    try {
      available = await runtime.getAvailable();
    } catch {
      available = [];
    }
    for (const raw of available) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as { provider?: unknown; id?: unknown; name?: unknown };
      add(row.provider, row.id, row.name);
    }
    // The env model is always selectable, even when the gateway does not list it.
    if (env.provider && env.model) add(env.provider, env.model, env.model);
    if (env.provider && configured && env.baseUrl && env.apiKey) {
      const gateway = await fetchGatewayModels(env.baseUrl, env.apiKey, env.api ?? DEFAULT_PI_API);
      for (const entry of gateway) add(env.provider, entry.model, entry.name);
    }
    const models = [...options.values()].sort(
      (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    );
    return {
      models,
      defaultModel: env.provider && env.model ? { provider: env.provider, model: env.model } : null,
    };
  } finally {
    if (tempAgentDir) rmSync(tempAgentDir, { recursive: true, force: true });
  }
}

export class AiService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly tenant = new TenantPrisma(prisma),
  ) {}

  /**
   * Draft translations, and — when asked — several candidates to choose between.
   *
   * What gets *written* is always one value: a translation entry holds one string, and writing three
   * would need a place to keep the two that were not chosen, which is a feature (`suggestions`), not a
   * field. So `options` is the answer to the request and `value` is its first candidate, written as a
   * DRAFT; a caller that wants a different candidate calls the ordinary draft endpoint with it. The
   * candidates come back in `options` for the UI to show and for the MCP caller to relay.
   */
  /**
   * Draft translations for entries, or for keys that have no entry in the target locale yet.
   *
   * The key form is not a convenience: the strings a translator wants AI help with are, by definition,
   * the ones with no entry in that locale — and the editor's AI button was unreachable for exactly
   * those. A key is resolved to its source text here, and the entry is created when a draft is written.
   *
   * Three modes, one endpoint:
   *
   *   - **preview** (`writeDrafts: false`): candidates only, nothing written — what the screen dialog
   *     shows, and what lets a person choose before anything lands in the project.
   *   - **draft** (`writeDrafts: true`): the model writes, and its first candidate is saved as a DRAFT.
   *   - **adopt** (`writeDrafts: true` + `chosen`): the caller picked one of the candidates, so the value
   *     is written as given and the model is not called again — it already answered, and asking twice
   *     costs a second request for a text the person has just read and chosen.
   */
  async draftTranslations(
    actor: ActorContext,
    projectId: string,
    input: {
      /** Entries to translate, when the caller has them (the editor always does). */
      entryIds?: string[];
      /** Keys to translate. `namespace` defaults to '' — the same identity a marker carries. */
      keys?: { key: string; namespace?: string | null }[];
      targetLocales: string[];
      provider?: string;
      writeDrafts: boolean;
      /**
       * How the translation should read: a named style (`concise` / `playful` / `formal`), `custom:…`,
       * or nothing for the plain register. Unknown values are refused with the list rather than
       * silently falling back — a caller that asked for 幽默 and got 默认 would have no way to tell.
       */
      style?: string | null;
      /** How many candidates to return; defaults to the minimum (3). Capped at `MAX_TRANSLATION_OPTIONS`. */
      options?: number;
      /** One of the candidates the caller chose: written instead of generating again. */
      chosen?: string;
      /**
       * Only translate keys whose copy appears on a UI screen under one of these control categories
       * (`button`, `title`, `input`, …). A key on several controls in several categories counts under
       * each of them; a key no screen shows is left out while the filter is on.
       */
      categories?: string[] | null;
      /** Per-key rules from the pending list: each applies only to the string it names. */
      rules?: { key: string; namespace?: string | null; rule: string }[] | null;
      /** Put every target into one model call instead of calling the model once per target. */
      batch?: boolean | null;
    },
  ) {
    assertRole(actor, projectId, Role.PRODUCT_MANAGER);
    if (!input.entryIds?.length && !input.keys?.length) {
      throw new LocaleHubError(
        ErrorCode.VALIDATION_ERROR,
        'Name what to translate: `entryIds` (entries you have) or `keys` (strings with no entry yet).',
        400,
      );
    }
    const style = resolveTranslationStyle(input.style);
    if (!style) {
      throw new LocaleHubError(
        ErrorCode.VALIDATION_ERROR,
        `Unknown translation style "${input.style}". Accepted: ${translationStyleIds().join(', ')}.`,
        400,
        { accepted: translationStyleIds() },
      );
    }
    const categoryFilter = parseControlCategories(input.categories);
    const requested = Math.round(input.options ?? MIN_TRANSLATION_OPTIONS);
    if (!Number.isFinite(requested) || requested < MIN_TRANSLATION_OPTIONS || requested > MAX_TRANSLATION_OPTIONS) {
      throw new LocaleHubError(
        ErrorCode.VALIDATION_ERROR,
        `Ask for between ${MIN_TRANSLATION_OPTIONS} and ${MAX_TRANSLATION_OPTIONS} options; got ${input.options}.`,
        400,
        { min: MIN_TRANSLATION_OPTIONS, max: MAX_TRANSLATION_OPTIONS },
      );
    }

    /** One (key, locale) pair to translate, and the entry it has there — if any. */
    interface Target {
      entryId: string | null;
      keyId: string;
      key: string;
      namespace: string;
      locale: string;
      source: string;
      sourceVersionId: string | null;
      /** The project's fixed conditions for the controls this key's copy sits on, prompt-ready. */
      conditions: string[];
      /** Exact same-source translation from the organisation's memory, when there is one. */
      memory: { id: string; targetText: string } | null;
      /** Chinese/English pair used as parallel references for non-zh/en target languages. */
      bilingual: BilingualReference | null;
    }

    // Read, model, write — three separate transactions, and the middle one is deliberately outside any.
    //
    // The first version did all three inside one `withOrganization` and it broke the moment a model
    // answered: the tenant transaction has a five-second budget, a single candidate call takes six to
    // twelve (an agent runtime, not a completion), and the write at the end then failed with "A commit
    // cannot be executed on an expired transaction" — after the model had already been paid for.
    const context = await this.tenant.withOrganization(actor.organizationId, async (tx) => {
      const project = await tx.project.findUniqueOrThrow({
        where: { id: projectId },
        select: {
          sourceLocale: true,
          aiPolicy: true,
          locales: { where: { status: 'ACTIVE' }, select: { code: true } },
        },
      });
      // The standing per-category conditions are a project setting: applied to every request, and
      // read here in the same transaction as the keys so a save mid-request cannot half-apply.
      const aiPolicy = parseAiPolicy(project.aiPolicy);
      const hasConditions = Object.keys(aiPolicy.categoryConditions ?? {}).length > 0;
      const ruleIndex = new Map<string, string>();
      for (const entry of input.rules ?? []) {
        const line = keyRuleConditionLine(entry.key, entry.rule);
        if (line) ruleIndex.set(`${entry.namespace ?? ''}\u0000${entry.key}`, line);
      }
      const targets: Target[] = [];

      if (input.entryIds?.length) {
        const entries = await tx.translationEntry.findMany({
          where: { id: { in: input.entryIds }, projectId },
          include: {
            key: {
              include: {
                namespace: { select: { name: true } },
                sourceVersions: { orderBy: { version: 'desc' }, take: 1 },
              },
            },
          },
        });
        for (const entry of entries) {
          for (const locale of input.targetLocales) {
            targets.push({
              entryId: entry.id,
              keyId: entry.keyId,
              key: entry.key.key,
              namespace: entry.key.namespace.name,
              locale,
              source: entry.key.sourceVersions[0]?.value ?? '',
              sourceVersionId: entry.key.sourceVersions[0]?.id ?? null,
              conditions: [],
              memory: null,
              bilingual: null,
            });
          }
        }
      }

      // A category filter needs to know which control each key appears under. Read in the same
      // transaction as the keys themselves so the two cannot answer from different states.
      const categoryIndex = categoryFilter || hasConditions ? await controlCategoryIndex(tx, projectId) : null;

      if (input.keys?.length) {
        const wanted = new Set(input.keys.map((entry) => `${entry.namespace ?? ''}\u0000${entry.key}`));
        const rows = await tx.translationKey.findMany({
          where: { projectId, archivedAt: null, key: { in: input.keys.map((entry) => entry.key) } },
          include: {
            namespace: { select: { name: true } },
            sourceVersions: { orderBy: { version: 'desc' }, take: 1 },
          },
        });
        const matching = rows.filter((row) => wanted.has(`${row.namespace.name}\u0000${row.key}`));
        const existing = matching.length
          ? await tx.translationEntry.findMany({
              where: { projectId, keyId: { in: matching.map((row) => row.id) }, localeCode: { in: input.targetLocales } },
              select: { id: true, keyId: true, localeCode: true },
            })
          : [];
        for (const row of matching) {
          for (const locale of input.targetLocales) {
            targets.push({
              // A key the project does not have, or one nobody has translated yet, both arrive with no
              // entry — and both are translatable. The entry is created when the draft is written.
              entryId: existing.find((entry) => entry.keyId === row.id && entry.localeCode === locale)?.id ?? null,
              keyId: row.id,
              key: row.key,
              namespace: row.namespace.name,
              locale,
              source: row.sourceVersions[0]?.value ?? '',
              sourceVersionId: row.sourceVersions[0]?.id ?? null,
              conditions: [],
              memory: null,
              bilingual: null,
            });
          }
        }
      }

      // For languages other than Chinese/English, offer the same key's Chinese and English texts as
      // a bilingual reference. Read in the same transaction as the strings, so the reference cannot
      // come from a different revision of the project.
      const zhByKey = new Map<string, string>();
      const enByKey = new Map<string, string>();
      if (targets.some((target) => !isZhOrEnLocale(target.locale)) && targets.length) {
        const keyIds = [...new Set(targets.map((target) => target.keyId))];
        const referenceCodes = project.locales
          .map((locale) => locale.code)
          .filter((code) => baseLanguage(code) === 'zh' || baseLanguage(code) === 'en');
        if (referenceCodes.length) {
          const referenceRows = await tx.translationEntry.findMany({
            where: {
              projectId,
              keyId: { in: keyIds },
              localeCode: { in: referenceCodes },
              value: { not: '' },
            },
            select: { keyId: true, localeCode: true, value: true },
            orderBy: { updatedAt: 'desc' },
          });
          for (const row of referenceRows) {
            const language = baseLanguage(row.localeCode);
            if (language === 'zh' && !zhByKey.has(row.keyId)) zhByKey.set(row.keyId, row.value);
            if (language === 'en' && !enByKey.has(row.keyId)) enByKey.set(row.keyId, row.value);
          }
        }
      }

      // Through the resolver, so a project term overrides the organisation's rather than being offered
      // alongside it — a model given both readings of one word picks whichever it prefers.
      const glossary = await resolveGlossary(tx, { organizationId: actor.organizationId, projectId });
      // Exact same-source approved translations from the organisation's memory — offered to the
      // model as reference, and counted when the model returns the remembered wording.
      const memoryIndex = await translationMemoryForTargets(tx, {
        organizationId: actor.organizationId,
        sourceLocale: project.sourceLocale,
        targets: targets.map((target) => ({ locale: target.locale, source: target.source })),
      });
      // Attach the standing conditions and the memory match before filtering: a key can sit on
      // several kinds of control across screens, and every configured one applies to the string.
      const annotated = targets.map((target) => {
        const categories = categoryIndex
          ? [...(categoryIndex.get(`${target.namespace}\u0000${target.key}`) ?? [])]
          : [];
        const memory =
          memoryIndex.get(`${canonicalizeLocaleTag(target.locale)}\u0000${contentHash(target.source)}`) ?? null;
        const conditions = categoryConditionLines(aiPolicy, categories);
        const rule = ruleIndex.get(`${target.namespace}\u0000${target.key}`);
        if (rule) conditions.push(rule);
        const sourceLanguage = baseLanguage(project.sourceLocale);
        const chineseReference =
          sourceLanguage === 'zh' ? target.source : (zhByKey.get(target.keyId) ?? '');
        const englishReference =
          sourceLanguage === 'en' ? target.source : (enByKey.get(target.keyId) ?? '');
        const bilingual =
          !isZhOrEnLocale(target.locale) && chineseReference.trim() && englishReference.trim()
            ? { chinese: chineseReference, english: englishReference }
            : null;
        return { ...target, conditions, memory, bilingual };
      });
      const kept = categoryFilter
        ? annotated.filter((target) => inCategories(categoryIndex!, categoryFilter, target))
        : annotated;
      return {
        sourceLocale: project.sourceLocale,
        targets: kept,
        glossary,
        translationModel: aiPolicy.translationModel ?? null,
        userPromptTemplate: aiPolicy.userPrompt ?? null,
      };
    });
    const provider = createProvider(input.provider, context.translationModel);

    const results: {
      entryId: string | null;
      namespace: string;
      key: string;
      locale: string;
      /** The first candidate — and, when drafts are written, the value that was written. */
      value: string;
      /** Every candidate the model offered, in the order it offered them. Always at least `value`. */
      options: string[];
      provider: string;
      style: string;
      /** The project's fixed conditions applied to this string, when it sits on configured controls. */
      conditions: string[];
      written: boolean;
      /** Why this one produced nothing, when it did. One refused string must not sink the request. */
      error?: string;
    }[] = [];

    const glossaryFor = (locale: string) =>
      context.glossary
        .map((term) => ({ term, translation: termTarget(term, locale) }))
        .filter(
          (pair): pair is { term: (typeof context.glossary)[number]; translation: string } =>
            pair.translation !== null,
        )
        .map((pair) => ({
          term: pair.term.term,
          translation: pair.translation,
          caseSensitive: pair.term.caseSensitive,
          forbidden: pair.term.forbiddenTargets?.[locale] ?? [],
        }));
    const chosen = input.chosen?.trim();
    const useBatch = Boolean(input.batch) && !chosen;
    let batchOptions: Record<string, string[]> | null = null;
    let batchError: string | null = null;
    if (useBatch) {
      const asks = context.targets
        .map((target, index) => ({ target, index, id: `item-${index + 1}` }))
        .filter(({ target }) => Boolean(target.source));
      if (asks.length) {
        try {
          const result = await provider.translateOptionsBatch({
            style,
            userPromptTemplate: context.userPromptTemplate,
            items: asks.map(({ target, id }) => ({
              id,
              key: target.key,
              text: target.source,
              sourceLocale: context.sourceLocale,
              targetLocale: target.locale,
              count: requested,
              glossary: formatGlossary(glossaryFor(target.locale)),
              conditions: target.conditions,
              memory: target.memory ? [`${target.source} => ${target.memory.targetText}`] : undefined,
              bilingual: target.bilingual,
            })),
          });
          batchOptions = result.options;
        } catch (error) {
          batchError = error instanceof Error ? error.message : String(error);
        }
      }
    }
    for (let targetIndex = 0; targetIndex < context.targets.length; targetIndex += 1) {
      const target = context.targets[targetIndex]!;
      if (!target.source) {
        results.push({
          entryId: target.entryId,
          namespace: target.namespace,
          key: target.key,
          locale: target.locale,
          value: '',
          options: [],
          provider: provider.id,
          style: style.id,
          conditions: target.conditions,
          written: false,
          error: '这条 Key 没有源文案，AI 无从翻译（先导入原文，或用 update_translation_draft 手写）',
        });
        continue;
      }

      let options: string[];
      if (chosen) {
        // Adopting a candidate: the value is the caller's, so the only thing to check is the one rule a
        // translation cannot break — the placeholders it must keep.
        const mismatch = comparePlaceholders(target.source, chosen);
        if (mismatch.missing.length) {
          results.push({
            entryId: target.entryId,
            namespace: target.namespace,
            key: target.key,
            locale: target.locale,
            value: '',
            options: [],
            provider: provider.id,
            style: style.id,
            conditions: target.conditions,
            written: false,
            error: `选中的这条丢了占位符：${mismatch.missing.join(', ')}——原样写进去会运行时报错，换一条或手改`,
          });
          continue;
        }
        options = [chosen];
      } else if (useBatch) {
        if (batchError) {
          results.push({
            entryId: target.entryId,
            namespace: target.namespace,
            key: target.key,
            locale: target.locale,
            value: '',
            options: [],
            provider: provider.id,
            style: style.id,
            conditions: target.conditions,
            written: false,
            error: batchError,
          });
          continue;
        }
        options = batchOptions?.[`item-${targetIndex + 1}`] ?? [];
      } else {
        try {
          // Always the options path, even for a caller that wants one: it is the same model call the
          // multi-candidate case makes, so a single-value result is simply the first of what came back
          // rather than a differently-prompted answer that might read differently.
          ({ options } = await provider.translateOptions({
            text: target.source,
            sourceLocale: context.sourceLocale,
            targetLocale: target.locale,
            count: requested,
            style,
            conditions: target.conditions,
            memory: target.memory ? [`${target.source} => ${target.memory.targetText}`] : undefined,
            bilingual: target.bilingual,
            userPromptTemplate: context.userPromptTemplate,
            glossary: glossaryFor(target.locale),
          }));
        } catch (error) {
          results.push({
            entryId: target.entryId,
            namespace: target.namespace,
            key: target.key,
            locale: target.locale,
            value: '',
            options: [],
            provider: provider.id,
            style: style.id,
            conditions: target.conditions,
            written: false,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
      }

      if (!options.length) {
        results.push({
          entryId: target.entryId,
          namespace: target.namespace,
          key: target.key,
          locale: target.locale,
          value: '',
          options: [],
          provider: provider.id,
          style: style.id,
          conditions: target.conditions,
          written: false,
          error: 'AI 没有返回译文（模型返回为空）',
        });
        continue;
      }

      const text = options[0] ?? '';
      if (text && target.memory && text.trim() === target.memory.targetText.trim()) {
        const memoryId = target.memory.id;
        await this.tenant.withOrganization(actor.organizationId, (tx) =>
          markTranslationMemoryUsed(tx, { organizationId: actor.organizationId, id: memoryId }),
        );
      }
      let entryId = target.entryId;
      let written = false;
      if (input.writeDrafts && text) {
        entryId = await this.tenant.withOrganization(actor.organizationId, async (tx) => {
          const localeRow = await tx.locale.upsert({
            where: { projectId_code: { projectId, code: target.locale } },
            create: { organizationId: actor.organizationId, projectId, code: target.locale, name: target.locale },
            update: {},
          });
          const saved = await upsertTranslation(tx, {
            organizationId: actor.organizationId,
            projectId,
            keyId: target.keyId,
            localeId: localeRow.id,
            localeCode: target.locale,
            value: text,
            // AI output is a DRAFT; approval is a human decision (spec §0.3).
            status: 'DRAFT',
            basedOnSourceVersionId: target.sourceVersionId,
            authorId: actor.userId,
            authorType: 'ai',
            comment: `AI draft from provider ${provider.id}`,
          });
          await emitProjectEvent(tx, {
            organizationId: actor.organizationId,
            projectId,
            eventType: 'TRANSLATION_UPDATED',
            resourceType: 'translation_entry',
            resourceId: saved.entryId,
            payload: { entryId: saved.entryId, key: target.key, locale: target.locale, status: 'DRAFT', aiProvider: provider.id },
            actorId: actor.userId,
            actorType: 'user',
          });
          return saved.entryId;
        });
        written = true;
      }

      results.push({
        entryId,
        namespace: target.namespace,
        key: target.key,
        locale: target.locale,
        value: text,
        options,
        provider: provider.id,
        style: style.id,
        conditions: target.conditions,
        written,
      });
    }

    return {
      provider: provider.id,
      style: style.id,
      styleLabel: style.label,
      optionsRequested: requested,
      results,
    };
  }

  /**
   * Translate what has no translation yet, and nothing else.
   *
   * The editor's 「一键增量翻译」: the selection is made **here**, not by the caller, because "有译文就
   * 不翻译" is a rule about the project's current state — a caller that decided a minute ago would be
   * working from a stale list, and a key that got translated in between must not be overwritten. A key
   * counts as missing when it has no entry in the locale, or an entry whose value is empty; an entry
   * that holds text — any status — is left alone.
   *
   * Bounded per call (`limit`), because one model call takes seconds and a batch is a request a
   * browser is waiting on: the caller loops, shows progress, and can stop between batches.
   */
  async translateMissing(
    actor: ActorContext,
    projectId: string,
    input: { locale: string; style?: string | null; limit?: number; categories?: string[] | null },
  ) {
    assertRole(actor, projectId, Role.PRODUCT_MANAGER);
    const limit = Math.min(Math.max(Math.round(input.limit ?? 3), 1), 20);
    const categoryFilter = parseControlCategories(input.categories);
    const missing = (locale: string) => ({
      projectId,
      archivedAt: null,
      // Prisma reads this as "no entry for the locale has a non-empty value": no entry at all and an
      // entry holding '' are both missing, which is exactly what the editor shows as 未翻译.
      entries: { none: { localeCode: locale, value: { not: '' } } },
    } as const);

    const keys = await this.tenant.withOrganization(actor.organizationId, async (tx) => {
      if (!categoryFilter) {
        return tx.translationKey.findMany({
          where: missing(input.locale),
          select: { key: true, namespace: { select: { name: true } } },
          orderBy: [{ key: 'asc' }],
          take: limit,
        });
      }
      // The category filter is about the UI screens, not the list: which keys still count as missing
      // has to be decided after reading both, in the same transaction so they cannot disagree.
      const rows = await tx.translationKey.findMany({
        where: missing(input.locale),
        select: { key: true, namespace: { select: { name: true } } },
        orderBy: [{ key: 'asc' }],
      });
      const index = await controlCategoryIndex(tx, projectId);
      return rows
        .filter((row) => inCategories(index, categoryFilter, { key: row.key, namespace: row.namespace.name }))
        .slice(0, limit);
    });
    if (!keys.length) return { translated: [], failed: [], remaining: 0 };

    const result = await this.draftTranslations(actor, projectId, {
      keys: keys.map((row) => ({ key: row.key, namespace: row.namespace.name })),
      targetLocales: [input.locale],
      writeDrafts: true,
      style: input.style,
      options: MIN_TRANSLATION_OPTIONS,
    });

    const translated = result.results
      .filter((row) => row.written)
      .map((row) => ({ key: row.key, locale: row.locale, value: row.value, options: row.options.length }));
    const failed = result.results
      .filter((row) => !row.written)
      .map((row) => ({ key: row.key, locale: row.locale, error: row.error ?? '没有返回译文' }));

    const remaining = await this.tenant.withOrganization(actor.organizationId, async (tx) => {
      if (!categoryFilter) return tx.translationKey.count({ where: missing(input.locale) });
      const rows = await tx.translationKey.findMany({
        where: missing(input.locale),
        select: { key: true, namespace: { select: { name: true } } },
      });
      const index = await controlCategoryIndex(tx, projectId);
      return rows.filter((row) => inCategories(index, categoryFilter, { key: row.key, namespace: row.namespace.name })).length;
    });
    return { translated, failed, remaining };
  }

  /**
   * Recognize an uploaded image into editable Chinese and English base segments.
   *
   * Only the zh/en bases are produced here; the caller edits them and then calls
   * `translateMaterialSegments` for the project's other languages. The project glossary applies.
   */
  async recognizeMaterialImage(
    actor: ActorContext,
    projectId: string,
    input: { imageBase64: string },
  ) {
    assertRole(actor, projectId, Role.TRANSLATOR);
    const image = decodeMaterialImage({ imageBase64: input.imageBase64 });
    const context = await this.tenant.withOrganization(actor.organizationId, async (tx) => {
      const project = await tx.project.findUnique({
        where: { id: projectId },
        select: { sourceLocale: true, aiPolicy: true },
      });
      if (!project) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Project ${projectId} not found`, 404);
      const aiPolicy = parseAiPolicy(project.aiPolicy);
      const terms = await resolveGlossary(tx, { organizationId: actor.organizationId, projectId });
      const baseLocales = [...new Set(['zh-CN', 'en-US', project.sourceLocale])];
      return {
        sourceLocale: project.sourceLocale,
        glossary: materialGlossaryLines(terms, baseLocales),
        translationModel: aiPolicy.translationModel ?? null,
      };
    });
    const provider = createProvider(undefined, context.translationModel);
    const result = await provider.recognizeImage({
      imageBase64: image.base64,
      mimeType: image.mimeType,
      glossary: context.glossary,
    });
    return {
      sourceLocale: context.sourceLocale,
      segments: result.segments,
      provider: result.provider,
      mimeType: image.mimeType,
      byteSize: image.byteSize,
    };
  }

  /**
   * Translate the editable zh/en base segments into the project's other target languages.
   *
   * Chinese and English are the bases, not targets: any project locale whose code starts with zh or
   * en is skipped, and the remaining active target locales are translated together in one call.
   */
  async translateMaterialSegments(
    actor: ActorContext,
    projectId: string,
    input: { segments: MaterialBaseSegment[]; targetLocales?: string[] | null },
  ) {
    assertRole(actor, projectId, Role.TRANSLATOR);
    const segments = input.segments.map((segment) => ({
      zh: segment.zh ?? '',
      en: segment.en ?? '',
    }));
    const context = await this.tenant.withOrganization(actor.organizationId, async (tx) => {
      const project = await tx.project.findUnique({
        where: { id: projectId },
        select: {
          sourceLocale: true,
          aiPolicy: true,
          locales: {
            where: { status: 'ACTIVE' },
            orderBy: { code: 'asc' },
            select: { code: true, isSource: true },
          },
        },
      });
      if (!project) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Project ${projectId} not found`, 404);
      const available = project.locales
        .filter(
          (locale) =>
            locale.code !== project.sourceLocale && !locale.isSource && !isZhOrEnLocale(locale.code),
        )
        .map((locale) => locale.code);
      if (!available.length) {
        throw new LocaleHubError(
          ErrorCode.VALIDATION_ERROR,
          '这个项目没有中文/英文以外的目标语言，无法继续翻译其他语言',
          422,
        );
      }
      const requested = [...new Set(input.targetLocales ?? [])];
      const invalid = requested.filter((locale) => !available.includes(locale));
      if (invalid.length) {
        throw new LocaleHubError(ErrorCode.VALIDATION_ERROR, `不是这个项目的其他目标语言：${invalid.join(', ')}`, 422);
      }
      const targetLocales = requested.length ? requested : available;
      const aiPolicy = parseAiPolicy(project.aiPolicy);
      const terms = await resolveGlossary(tx, { organizationId: actor.organizationId, projectId });
      return {
        sourceLocale: project.sourceLocale,
        targetLocales,
        glossary: materialGlossaryLines(terms, targetLocales),
        translationModel: aiPolicy.translationModel ?? null,
      };
    });
    const provider = createProvider(undefined, context.translationModel);
    const result = await provider.translateMaterialSegments({
      segments,
      targetLocales: context.targetLocales,
      glossary: context.glossary,
    });
    return {
      sourceLocale: context.sourceLocale,
      targetLocales: context.targetLocales,
      segments: result.segments,
      provider: result.provider,
    };
  }

  async reviewSuggestions(actor: ActorContext, projectId: string, entryIds: string[]) {
    assertRole(actor, projectId, Role.REVIEWER);
    // The rows and the review-model choice out; the reviews outside, same reason as
    // `draftTranslations`: a model call outlives the five-second tenant transaction, and the review
    // here used to be one call per entry *inside* it.
    const { entries, reviewModel } = await this.tenant.withOrganization(actor.organizationId, async (tx) => {
      const project = await tx.project.findUnique({ where: { id: projectId }, select: { aiPolicy: true } });
      const rows = await tx.translationEntry.findMany({
        where: { id: { in: entryIds }, projectId },
        include: { key: { include: { sourceVersions: { orderBy: { version: 'desc' }, take: 1 } } } },
      });
      return { entries: rows, reviewModel: parseAiPolicy(project?.aiPolicy).reviewModel ?? null };
    });
    const provider = createProvider(undefined, reviewModel);
    const out: { entryId: string; key: string; locale: string; issues: unknown[]; provider: string; advisory: true }[] = [];
    for (const entry of entries) {
      const review = await provider.review({
        source: entry.key.sourceVersions[0]?.value ?? '',
        target: entry.value,
        targetLocale: entry.localeCode,
      });
      out.push({
        entryId: entry.id,
        key: entry.key.key,
        locale: entry.localeCode,
        issues: review.issues,
        provider: review.provider,
        // AI review is advisory only and never changes status by itself.
        advisory: true,
      });
    }
    return out;
  }
}
