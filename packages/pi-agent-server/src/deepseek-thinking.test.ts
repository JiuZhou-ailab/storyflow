// input: Managed DeepSeek catalog entries registered through the custom-endpoint path and a loopback provider
// output: Actual request bodies for every thinking level on call_llm and the primary session (#682)
// pos: Guards the declared DeepSeek thinking dialect, which Pi cannot detect behind a relay
import { expect, test } from 'bun:test';
import type { ThinkingLevel } from '../../shared/src/agent/thinking-levels.ts';
import { THINKING_LEVEL_IDS } from '../../shared/src/agent/thinking-levels.ts';
import {
  cloneManagedModelCatalog,
  projectManagedModelForCatalogVersion,
  type ManagedModelDefinition,
} from '../../shared/src/config/managed-model-catalog.ts';
import type { ModelDefinition } from '../../shared/src/config/models.ts';
import { fixture } from './managed-fallback.fixture.ts';
import { queryLlmWithEphemeralPiSession } from './ephemeral-llm-query.ts';

const DEEPSEEK = cloneManagedModelCatalog('openai-completions').filter(model => model.shortName === 'DeepSeek');

/** `reasoning_effort` Pi must send after clamping each Storyflow level; `null` means thinking disabled. */
const EXPECTED_EFFORT: Record<string, Record<ThinkingLevel, string | null>> = {
  'DeepSeek V4 Pro': { off: null, low: 'high', medium: 'high', high: 'high', xhigh: 'max', max: 'max' },
  'DeepSeek V4.1 Flash': { off: null, low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' },
};

/** Output cap for `maxTokens: 4000`: the relay counts reasoning against it, so thinking levels add headroom. */
const EXPECTED_BUDGET: Record<ThinkingLevel, number> = {
  off: 4000, low: 8096, medium: 12192, high: 20384, xhigh: 20384, max: 20384,
};

/**
 * Mirrors the relay observed in C10: thinking is on unless explicitly disabled, so a request that
 * omits `thinking` spends the whole budget on reasoning_content and stops with `length`.
 */
function relay(model: string, body: Record<string, unknown>): Response {
  const thinking = (body.thinking as { type?: string } | undefined)?.type;
  const chunk = (delta: object, finish_reason: string | null) => ({
    id: 'deepseek', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason }],
  });
  const events = thinking === 'disabled'
    ? [chunk({ role: 'assistant', content: 'OK' }, null), chunk({}, 'stop')]
    : thinking === 'enabled'
      ? [chunk({ role: 'assistant', reasoning_content: 'Checking.' }, null), chunk({ content: 'OK' }, null), chunk({}, 'stop')]
      : [chunk({ role: 'assistant', reasoning_content: 'Still thinking' }, null), chunk({}, 'length')];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

function queryContext(f: Parameters<Parameters<typeof fixture>[0]>[0]) {
  return {
    config: { ...f.config, thinkingLevel: 'max', piAuth: { provider: 'fixture' } } as never,
    cwd: f.root, modelRuntime: f.session.modelRuntime, preferCustomEndpoint: false, debug() {},
  };
}

function expectDialect(body: Record<string, unknown>, effort: string | null) {
  if (effort === null) {
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body).not.toHaveProperty('reasoning_effort');
  } else {
    expect(body.thinking).toEqual({ type: 'enabled' });
    expect(body.reasoning_effort).toBe(effort);
  }
}

const options = (catalog: ModelDefinition[]) => ({ catalog, models: catalog.map(model => model.id) });

test('managed catalog declares the DeepSeek dialect for both DeepSeek models', () => {
  expect(DEEPSEEK.map(model => model.name).sort()).toEqual(Object.keys(EXPECTED_EFFORT).sort());
  for (const model of DEEPSEEK) {
    expect(model).toMatchObject({ supportsThinking: true, thinkingFormat: 'deepseek' });
    // A null `off` would make Pi omit `thinking: {type: "disabled"}`.
    expect(model.thinkingLevelMap?.off).not.toBeNull();
  }
});

for (const model of DEEPSEEK) {
  test(`call_llm sends the declared thinking dialect at every level: ${model.name}`, async () => {
    await fixture(async f => {
      for (const level of THINKING_LEVEL_IDS) {
        const before = f.requests.length;
        const result = await queryLlmWithEphemeralPiSession(
          { prompt: 'Reply OK', model: model.id, thinkingLevel: level, maxTokens: 4000 }, queryContext(f));
        expect(f.requests).toHaveLength(before + 1);
        expectDialect(f.requests[before]!.body, EXPECTED_EFFORT[model.name]![level]);
        expect(f.requests[before]!.body.max_completion_tokens).toBe(EXPECTED_BUDGET[level]);
        expect(result).toMatchObject({ status: 'completed', text: 'OK', model: model.id, maxTokens: EXPECTED_BUDGET[level] });
      }
    }, (id, _index, body) => relay(id, body), undefined, options([model]));
  });

  test(`primary session sends the declared thinking dialect at every level: ${model.name}`, async () => {
    await fixture(async f => {
      for (const level of THINKING_LEVEL_IDS) {
        const before = f.requests.length;
        f.session.setThinkingLevel(level);
        await f.session.prompt(`Reply OK (${level})`);
        expect(f.requests).toHaveLength(before + 1);
        expectDialect(f.requests[before]!.body, EXPECTED_EFFORT[model.name]![level]);
      }
    }, (id, _index, body) => relay(id, body), undefined, options([model]));
  });
}

test('pre-v4 projection reproduces C10: off sends nothing and the relay exhausts the budget thinking', async () => {
  const legacy = DEEPSEEK.map(model => projectManagedModelForCatalogVersion(
    { ...model, api: 'openai-completions' } as ManagedModelDefinition, 3,
  ));
  for (const model of legacy) {
    expect(model).toMatchObject({ supportsThinking: false });
    expect(model).not.toHaveProperty('thinkingFormat');
    expect(model).not.toHaveProperty('thinkingLevelMap');
  }
  await fixture(async f => {
    const result = await queryLlmWithEphemeralPiSession(
      { prompt: 'Reply OK', model: legacy[0]!.id, thinkingLevel: 'off', maxTokens: 4000 }, queryContext(f));
    expect(f.requests[0]!.body).not.toHaveProperty('thinking');
    expect(f.requests[0]!.body.max_completion_tokens).toBe(4000);
    expect(result).toMatchObject({ status: 'incomplete', stopReason: 'length', text: '' });
  }, (id, _index, body) => relay(id, body), undefined, options(legacy));
});

test('an openai-completions model without a declared dialect keeps the generic request shape', async () => {
  const plain = [{ id: 'plain-reasoning-model', name: 'Plain', supportsThinking: true } as ModelDefinition];
  await fixture(async f => {
    for (const [level, effort] of [['off', undefined], ['medium', 'medium']] as const) {
      const before = f.requests.length;
      await queryLlmWithEphemeralPiSession(
        { prompt: 'Reply OK', model: 'plain-reasoning-model', thinkingLevel: level, maxTokens: 4000 }, queryContext(f));
      const body = f.requests[before]!.body;
      expect(body).not.toHaveProperty('thinking');
      expect(body.reasoning_effort).toBe(effort);
    }
  }, (id, _index, body) => relay(id, body), undefined, options(plain));
});
