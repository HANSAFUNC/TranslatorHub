import { describe, expect, it } from 'vitest';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProvider, piModelEnv, piSdkSpecifier, PiProvider } from '../ai';
import { resolveTranslationStyle } from '@localehub/contracts';

/**
 * The pi provider, without a model behind it.
 *
 * Two things matter here and neither is the translation. First, this is the only provider that runs a
 * model *with an agent runtime* behind it, so the call has to be built to take its teeth out — no
 * tools, no prompt-template expansion, nothing discovered from the working directory — and that has to
 * be pinned or a later edit quietly hands an agent the filesystem. Second, the SDK is optional, so
 * choosing this provider without it installed has to say which provider was chosen and what to install
 * rather than failing as an unresolved module three frames down.
 */
interface Captured {
  options?: Record<string, unknown>;
  promptOptions?: Record<string, unknown>;
  disposed?: boolean;
  /** Every prompt the provider sent, in order — how a test sees that a second call happened. */
  prompts?: string[];
  /** Provider registrations the runtime received — the env credential/endpoint path. */
  providerRegistrations?: { providerId: string; config: Record<string, unknown> }[];
  /** The options ModelRuntime.create was called with (authPath / modelsPath). */
  runtimeOptions?: Record<string, unknown>;
}

function fakeSdk(
  captured: Captured,
  answers: string[] = ['  Start learning  '],
  knownProviders: string[] = [],
  transcript: unknown[] = [],
) {
  // One answer per `prompt` call, so a test can pin "it asked again because the first answer was short".
  captured.prompts = [];
  captured.providerRegistrations = [];
  const registered = new Set<string>();
  let index = 0;
  return {
    createAgentSession: async (options: Record<string, unknown>) => {
      captured.options = options;
      return {
        session: {
          prompt: async (text: string, promptOptions?: Record<string, unknown>) => {
            captured.promptOptions = promptOptions;
            captured.prompts!.push(text);
          },
          getLastAssistantText: () => answers[Math.min(index++, answers.length - 1)] ?? '',
          state: { messages: transcript },
          dispose: () => {
            captured.disposed = true;
          },
        },
      };
    },
    ModelRuntime: {
      create: async (options?: Record<string, unknown>) => {
        captured.runtimeOptions = options;
        return {
          getModel: (provider: string, model: string) => ({ provider, id: model }),
          getProvider: (providerId: string) =>
            knownProviders.includes(providerId) || registered.has(providerId) ? { id: providerId } : undefined,
          registerProvider: (providerId: string, config: Record<string, unknown>) => {
            captured.providerRegistrations!.push({ providerId, config });
            registered.add(providerId);
          },
          getAvailable: async () => [],
        };
      },
    },
    SessionManager: { inMemory: () => ({}) },
  };
}

describe('the pi provider', () => {
  it('runs the model with no tools, no template expansion, and its own working directory', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'gpt-61-sol',
      model: 'ctyun/glm-5.3-flash',
      load: async () => fakeSdk(captured),
    });
    const result = await provider.translate({ text: '去学习', sourceLocale: 'zh-CN', targetLocale: 'en-US' });

    // The teeth: an agent runtime asked to translate a string must not be able to act on it.
    expect(captured.options?.noTools).toBe('all');
    expect(captured.promptOptions?.expandPromptTemplates).toBe(false);
    // Its own empty directory, so no AGENTS.md or project setting reaches the model.
    expect(typeof captured.options?.cwd).toBe('string');
    expect(captured.options?.cwd).not.toBe(process.cwd());
    // And the session is not left open behind the response.
    expect(captured.disposed).toBe(true);
    // The text is trimmed: a model that pads its answer should not put whitespace into a translation.
    expect(result).toMatchObject({ text: 'Start learning', provider: 'pi' });
  });

  it('registers PI_API_KEY and PI_BASE_URL over the catalogue, in memory only', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'gpt-61-sol',
      model: 'ctyun/glm-5.3-flash',
      apiKey: 'sk-env-secret',
      baseUrl: 'https://io.example.test',
      load: async () => fakeSdk(captured, ['Start learning'], ['gpt-61-sol']),
    });
    await provider.translate({ text: '去学习', sourceLocale: 'zh-CN', targetLocale: 'en-US' });
    expect(captured.providerRegistrations).toEqual([
      { providerId: 'gpt-61-sol', config: { baseUrl: 'https://io.example.test', apiKey: 'sk-env-secret' } },
    ]);
    // The key configures the request; it is never pasted into the prompt.
    expect(captured.prompts![0]).not.toContain('sk-env-secret');
  });

  it('defines a provider from the environment when pi\'s catalogue does not know it', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'env-only',
      model: 'glm-test',
      apiKey: 'sk-env-secret',
      baseUrl: 'https://gateway.example.test',
      api: 'openai-completions',
      load: async () => fakeSdk(captured, ['Start learning'], []),
    });
    await provider.translate({ text: '去学习', sourceLocale: 'zh-CN', targetLocale: 'en-US' });
    const registration = captured.providerRegistrations![0]!;
    expect(registration.providerId).toBe('env-only');
    expect(registration.config).toMatchObject({
      baseUrl: 'https://gateway.example.test',
      apiKey: 'sk-env-secret',
      api: 'openai-completions',
    });
    expect(registration.config.models).toEqual([
      expect.objectContaining({ id: 'glm-test', name: 'glm-test', input: ['text', 'image'] }),
    ]);
  });

  it('keeps env credentials away from an absent PI_AGENT_DIR (no EACCES on /pi-agent/auth.json)', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'gpt-61-sol',
      model: 'ctyun/glm-5.3-flash',
      apiKey: 'sk-env-secret',
      baseUrl: 'https://io.example.test',
      agentDir: '/definitely-not-mounted-pi-agent',
      load: async () => fakeSdk(captured, ['Start learning'], ['gpt-61-sol']),
    });
    await provider.translate({ text: '去学习', sourceLocale: 'zh-CN', targetLocale: 'en-US' });
    // A throwaway writable credential store is used instead of the configured-but-absent directory.
    expect(String(captured.runtimeOptions?.authPath)).not.toContain('definitely-not-mounted-pi-agent');
    expect(String(captured.runtimeOptions?.authPath)).toContain('localehub-pi-agent-');
  });

  it('refuses env overrides without a provider and model', async () => {
    const missingTarget = new PiProvider({ apiKey: 'sk-env-secret', load: async () => fakeSdk({}) });
    await expect(
      missingTarget.translate({ text: '去学习', sourceLocale: 'zh-CN', targetLocale: 'en-US' }),
    ).rejects.toThrow(/PI_PROVIDER and PI_MODEL/);
  });

  it('defines an unknown provider with the default api when PI_API is not set', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'not-in-catalogue',
      model: 'm1',
      baseUrl: 'https://gateway.example.test',
      apiKey: 'sk-env-secret',
      load: async () => fakeSdk(captured, ['ok'], []),
    });
    await provider.translate({ text: '去学习', sourceLocale: 'zh-CN', targetLocale: 'en-US' });
    expect(captured.providerRegistrations![0]!.config).toMatchObject({ api: 'anthropic-messages' });
  });

  it('reports the model\'s own error instead of treating it as an empty answer', async () => {
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () =>
        fakeSdk({}, [''], ['test-provider'], [
          { role: 'assistant', stopReason: 'error', errorMessage: '401 {"error":{"message":"Invalid token"}}' },
        ]),
    });
    await expect(
      provider.translateOptions({ text: '确定', sourceLocale: 'zh-CN', targetLocale: 'en-US', count: 3, style: resolveTranslationStyle('default')! }),
    ).rejects.toThrow(/Invalid token/);
  });

  it('hints at the endpoint protocol/path when the stream ends without finish_reason', async () => {
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () =>
        fakeSdk({}, [''], ['test-provider'], [
          { role: 'assistant', stopReason: 'error', errorMessage: 'Stream ended without finish_reason' },
        ]),
    });
    await expect(
      provider.translateOptions({ text: '确定', sourceLocale: 'zh-CN', targetLocale: 'en-US', count: 3, style: resolveTranslationStyle('default')! }),
    ).rejects.toThrow(/PI_BASE_URL includes the API path/);
  });

  it('createProvider applies a selected translation/review model to its own provider', () => {
    process.env.PI_PROVIDER = '保销科技有限公司';
    process.env.PI_MODEL = 'ctyun/deepseek-v4.1-flash-1017';
    process.env.PI_API_KEY = 'sk-env';
    process.env.PI_BASE_URL = 'https://gateway.example.test/v1';
    process.env.PI_API = 'openai-completions';
    try {
      const same = createProvider('pi', { provider: '保销科技有限公司', model: 'ctyun/other' }) as unknown as {
        options: { provider?: string; model?: string; apiKey?: string; baseUrl?: string; api?: string };
      };
      expect(same.options).toMatchObject({
        provider: '保销科技有限公司',
        model: 'ctyun/other',
        apiKey: 'sk-env',
        baseUrl: 'https://gateway.example.test/v1',
        api: 'openai-completions',
      });
      const other = createProvider('pi', { provider: 'anthropic', model: 'claude-sonnet-5' }) as unknown as {
        options: { provider?: string; model?: string; apiKey?: string; baseUrl?: string; api?: string };
      };
      expect(other.options).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5' });
      // The env endpoint belongs to the env provider; another provider keeps its own credentials.
      expect(other.options.apiKey).toBeUndefined();
      expect(other.options.baseUrl).toBeUndefined();
      expect(other.options.api).toBeUndefined();
    } finally {
      delete process.env.PI_PROVIDER;
      delete process.env.PI_MODEL;
      delete process.env.PI_API_KEY;
      delete process.env.PI_BASE_URL;
      delete process.env.PI_API;
    }
  });

  it('asks the review model for Simplified Chinese messages and returns them parsed', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () =>
        fakeSdk(captured, ['{"issues":[{"code":"NEGATION_LOST","message":"译文遗漏了原文中的否定","severity":"ERROR"}]}']),
    });
    const result = await provider.review({ source: 'Do not delete', target: '删除', targetLocale: 'zh-CN' });
    expect(captured.prompts![0]).toContain('Simplified Chinese');
    expect(result.issues).toEqual([{ code: 'NEGATION_LOST', message: '译文遗漏了原文中的否定', severity: 'ERROR' }]);
  });

  it('names itself and the install command when the SDK is not there', async () => {
    const provider = new PiProvider({
      load: async () => {
        throw new Error('MODULE_NOT_FOUND');
      },
    });
    await expect(provider.translate({ text: 'a', sourceLocale: 'zh-CN', targetLocale: 'en-US' })).rejects.toThrow(
      /pi.*pi-coding-agent/s,
    );
  });

  it('needs no key of its own, and no policy to select it', () => {
    // There is nothing to configure for the provider to be *selected* — the credentials belong to the
    // machine's pi, not to the platform. (There used to be an `AI_DEFAULT_POLICY` to name one of
    // several; with one provider left it went with the others.)
    expect(createProvider().id).toBe('pi');
  });
});

describe('the only provider there is', () => {
  it('is pi, with no policy to configure', async () => {
    process.env.PI_PROVIDER = 'gpt-61-sol';
    process.env.PI_MODEL = 'ctyun/glm-5.3-flash';
    try {
      expect(createProvider().id).toBe('pi');
    } finally {
      delete process.env.PI_PROVIDER;
      delete process.env.PI_MODEL;
    }
  });

  it('refuses a provider it does not have, by name', () => {
    // `anthropic`, `ollama` and the offline heuristic used to be options. A caller still asking for one
    // is told the truth rather than served by a different model — and a deployment that used to run on
    // the heuristic now gets an error instead of "translations" that were the source text back.
    for (const gone of ['anthropic', 'ollama', 'heuristic', 'hybrid', 'openai']) {
      expect(() => createProvider(gone), gone).toThrowError(/pi is the only one/);
    }
  });
});

describe('where the SDK is loaded from', () => {
  it('uses the bare specifier by default', () => {
    // Nothing declares the dependency, so a workspace install only has it if somebody added it by
    // hand; the container image mounts it into node_modules. Both routes go through the specifier.
    expect(piSdkSpecifier({})).toBe('@earendil-works/pi-coding-agent');
  });

  it('loads from the pi installation this machine already has, when told where it is', () => {
    // The package is ~150 MB and ships a whole terminal agent. A machine that already runs `pi` has
    // it, and pointing at that copy beats installing a second one — which is what this is for.
    expect(piSdkSpecifier({ PI_SDK_PATH: '/opt/pi/pi-coding-agent' })).toBe('file:///opt/pi/pi-coding-agent/dist/index.js');
  });

  it('takes a file path as given', () => {
    expect(piSdkSpecifier({ PI_SDK_PATH: '/opt/pi/dist/index.mjs' })).toBe('file:///opt/pi/dist/index.mjs');
  });

  it('ignores a blank value', () => {
    expect(piSdkSpecifier({ PI_SDK_PATH: '   ' })).toBe('@earendil-works/pi-coding-agent');
  });
});

/**
 * Several candidates from one question.
 *
 * The field round: a translator asked for one value gets the model's first idea, which is usually the
 * most literal one — so the platform asks for three in one call, and the parsing has to survive the two
 * ways a model answers: the JSON array it was asked for, and prose with a list in it. A candidate that
 * loses a placeholder is dropped (that is a crash, not a register), and a short answer buys exactly one
 * follow-up that names what was already offered — never a third call.
 */
describe('translation candidates', () => {
  const style = (id: string) => {
    const resolved = resolveTranslationStyle(id);
    if (!resolved) throw new Error(id);
    return resolved;
  };

  it('parses the JSON array in one call, and keeps the order', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => fakeSdk(captured, ['["Go learn", "Start learning", "Begin now"]']),
    });
    const result = await provider.translateOptions({
      text: '去学习',
      sourceLocale: 'zh-CN',
      targetLocale: 'en-US',
      count: 3,
      style: style('concise'),
    });
    expect(result.options).toEqual(['Go learn', 'Start learning', 'Begin now']);
    expect(captured.prompts).toHaveLength(1);
    // The style is in the prompt, or "简短" would be a word in a menu and nothing more.
    expect(captured.prompts![0]).toContain('as short as');
  });

  it('asks once more when the answer came back short, naming what was already offered', async () => {
    const captured: Captured = {};
    // One SDK instance for both rounds: `load` is called per model call, and a fresh fake per call
    // would replay the first answer — the mistake this test exists to catch in the provider, made in
    // the fake.
    const sdk = fakeSdk(captured, ['["Go learn"]', '["Start learning", "Begin now"]']);
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => sdk,
    });
    const result = await provider.translateOptions({
      text: '去学习',
      sourceLocale: 'zh-CN',
      targetLocale: 'en-US',
      count: 3,
      style: style('default'),
    });
    expect(result.options).toEqual(['Go learn', 'Start learning', 'Begin now']);
    expect(captured.prompts).toHaveLength(2);
    expect(captured.prompts![1]).toContain('Already offered');
    expect(captured.prompts![1]).toContain('Go learn');
  });

  it('drops a candidate that loses a placeholder, and the follow-up fills the gap', async () => {
    const captured: Captured = {};
    const sdk = fakeSdk(captured, [
      '["%d items in your cart", "Your cart has several items"]',
      '["Your cart has %d things"]',
    ]);
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => sdk,
    });
    const result = await provider.translateOptions({
      text: '购物车里有 %d 件商品',
      sourceLocale: 'zh-CN',
      targetLocale: 'en-US',
      count: 2,
      style: style('default'),
    });
    expect(result.options).toEqual(['%d items in your cart', 'Your cart has %d things']);
  });

  it('passes translation-memory references into the prompt', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => fakeSdk(captured, ['["お会計", "チェックアウト", "精算"]']),
    });
    await provider.translateOptions({
      text: 'Checkout',
      sourceLocale: 'en-US',
      targetLocale: 'ja-JP',
      count: 3,
      style: style('default'),
      memory: ['Checkout => お会計'],
    });
    expect(captured.prompts![0]).toContain('Translation memory');
    expect(captured.prompts![0]).toContain('Checkout => お会計');
  });

  it('passes the Chinese/English bilingual reference into the translation prompt', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => fakeSdk(captured, ['["今すぐ支払う","支払う","決済"]']),
    });
    await provider.translateOptions({
      text: '立即支付',
      sourceLocale: 'zh-CN',
      targetLocale: 'ja-JP',
      count: 3,
      style: style('default'),
      bilingual: { chinese: '立即支付', english: 'Pay now' },
    });
    expect(captured.prompts![0]).toContain('Chinese: 立即支付');
    expect(captured.prompts![0]).toContain('English: Pay now');
  });

  it('uses a project userPromptTemplate instead of the built-in user message', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => fakeSdk(captured, ['["Custom option"]']),
    });
    await provider.translateOptions({
      text: '立即支付',
      sourceLocale: 'zh-CN',
      targetLocale: 'ja-JP',
      count: 3,
      style: style('default'),
      userPromptTemplate: 'CUSTOM PROMPT {{targetLocale}} :: {{text}}',
    });
    expect(captured.prompts![0]).toContain('CUSTOM PROMPT ja-JP :: 立即支付');
  });

  it('puts the project\'s fixed control conditions into the prompt, on the first call and the follow-up', async () => {
    const captured: Captured = {};
    const sdk = fakeSdk(captured, ['["Go learn"]', '["Start learning", "Begin now"]']);
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => sdk,
    });
    await provider.translateOptions({
      text: '去学习',
      sourceLocale: 'zh-CN',
      targetLocale: 'en-US',
      count: 3,
      style: style('default'),
      conditions: ['For button (按钮) controls: 不超过 8 个字'],
    });
    expect(captured.prompts).toHaveLength(2);
    expect(captured.prompts![0]).toContain('Requirements: For button (按钮) controls: 不超过 8 个字');
    expect(captured.prompts![1]).toContain('Requirements: For button (按钮) controls: 不超过 8 个字');
  });

  it('translates all items in one model call and maps candidates by item id', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () =>
        fakeSdk(captured, [
          '{"item-1":["Pay now","Pay","Complete payment"],"item-2":["Go back","Return","Back"]}',
        ]),
    });
    const result = await provider.translateOptionsBatch({
      style: style('default'),
      items: [
        {
          id: 'item-1',
          key: 'pay',
          text: '立即支付',
          sourceLocale: 'zh-CN',
          targetLocale: 'en-US',
          count: 3,
          conditions: ['For button (按钮) controls: 简短'],
        },
        { id: 'item-2', key: 'back', text: '返回', sourceLocale: 'zh-CN', targetLocale: 'en-US', count: 3 },
      ],
    });
    expect(captured.prompts).toHaveLength(1);
    expect(captured.prompts![0]).toContain('立即支付');
    expect(captured.prompts![0]).toContain('返回');
    expect(captured.prompts![0]).toContain('For button (按钮) controls: 简短');
    expect(result.options['item-1']).toEqual(['Pay now', 'Pay', 'Complete payment']);
    expect(result.options['item-2']).toEqual(['Go back', 'Return', 'Back']);
  });

  it('recognizes an image into zh/en bases in one vision call', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => fakeSdk(captured, ['{"segments":[{"zh":"立即支付","en":"Pay now"}]}']),
    });
    const result = await provider.recognizeImage({
      imageBase64: 'AAAA',
      mimeType: 'image/png',
      glossary: 'For en-US:\n立即支付 => Pay now',
    });
    expect(captured.prompts).toHaveLength(1);
    expect(captured.prompts![0]).toContain('立即支付 => Pay now');
    expect(captured.promptOptions?.images).toEqual([{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
    expect(result).toEqual({
      provider: 'pi',
      segments: [{ zh: '立即支付', en: 'Pay now' }],
    });
  });

  it('translates zh/en bases into other locales in one text call', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () =>
        fakeSdk(captured, [
          '{"segments":[{"zh":"立即支付","en":"Pay now","translations":{"ja-JP":"今すぐ支払う"}}]}',
        ]),
    });
    const result = await provider.translateMaterialSegments({
      segments: [{ zh: '立即支付', en: 'Pay now' }],
      targetLocales: ['ja-JP'],
      glossary: 'For ja-JP:\n立即支付 => 今すぐ支払う',
    });
    expect(captured.prompts).toHaveLength(1);
    expect(captured.prompts![0]).toContain('今すぐ支払う');
    expect(captured.prompts![0]).toContain('Pay now');
    expect(captured.promptOptions?.images).toBeUndefined();
    expect(result).toEqual({
      provider: 'pi',
      segments: [{ zh: '立即支付', en: 'Pay now', translations: { 'ja-JP': '今すぐ支払う' } }],
    });
  });

  it('falls back to one value when the model will not produce a list', async () => {
    const captured: Captured = {};
    const provider = new PiProvider({
      provider: 'test-provider',
      model: 'test-model',
      load: async () => fakeSdk(captured, ['去学习', 'Go learn']),
    });
    const result = await provider.translateOptions({
      text: '去学习',
      sourceLocale: 'zh-CN',
      targetLocale: 'en-US',
      count: 3,
      style: style('default'),
    });
    // One candidate is still a translation; an error would have hidden the value the model did write.
    expect(result.options.length).toBeGreaterThanOrEqual(1);
    expect(result.provider).toBe('pi');
  });
});

describe('the model from the environment', () => {
  it('reads PI_PROVIDER, PI_MODEL, PI_API_KEY, PI_BASE_URL and PI_API, trimming and stripping a trailing slash', () => {
    expect(
      piModelEnv({
        PI_PROVIDER: ' gpt-61-sol ',
        PI_MODEL: 'ctyun/glm-5.3-flash',
        PI_API_KEY: ' sk-env-secret ',
        PI_BASE_URL: 'https://io.example.test/',
        PI_API: 'anthropic-messages',
      }),
    ).toEqual({
      provider: 'gpt-61-sol',
      model: 'ctyun/glm-5.3-flash',
      apiKey: 'sk-env-secret',
      baseUrl: 'https://io.example.test',
      api: 'anthropic-messages',
    });
    expect(piModelEnv({})).toEqual({ provider: undefined, model: undefined, agentDir: undefined, apiKey: undefined, baseUrl: undefined, api: undefined });
  });

  it('reads PI_API_KEY from PI_API_KEY_FILE, the platform secret convention, and refuses a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'localehub-pi-env-'));
    try {
      const file = join(dir, 'pi_api_key');
      writeFileSync(file, 'sk-from-file\n');
      expect(piModelEnv({ PI_API_KEY_FILE: file }).apiKey).toBe('sk-from-file');
      expect(() => piModelEnv({ PI_API_KEY_FILE: join(dir, 'missing') })).toThrow(/PI_API_KEY_FILE/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
