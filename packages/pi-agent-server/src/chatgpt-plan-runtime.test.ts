import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, Model } from '@earendil-works/pi-ai';
import type { PiInitMessage } from '../../shared/src/agent/backend/pi/protocol.ts';
import { queryLlmWithEphemeralPiSession } from './ephemeral-llm-query.ts';
import { protocolCompletion } from './managed-fallback.fixture.ts';
import { PiModelRuntime } from './pi-model-runtime.ts';

const modelId = 'gpt-6.2-sol';
const credential = (key: string): PiInitMessage['piAuth'] => ({
  provider: 'openai', credential: { type: 'api_key', key },
});

function setup() {
  const config: PiInitMessage = {
    type: 'init', apiKey: '', model: modelId, cwd: '.', thinkingLevel: 'medium',
    workspaceRootPath: '.', sessionId: 'fixture', sessionPath: '', workingDirectory: '.',
    plansFolderPath: '.', chatGptPlan: { modelIds: [modelId] }, piAuth: credential('local-fixture-token'),
  };
  const child = new PiModelRuntime(() => config, () => {}, () => {});
  return { child, config };
}

test('subscription credentials stay on host-approved public OpenAI Responses models', async () => {
  const { child } = setup();
  await child.updateCredential(credential('rotated-fixture-token'));
  const runtime = await child.getModelsRuntime();
  expect(runtime.getAllModels('openai').map(model => model.id)).toEqual([modelId]);
  await expect(runtime.getAuth('openai').then(result => result?.auth.apiKey)).resolves.toBe('rotated-fixture-token');
  expect(child.resolveModel(runtime, `pi/${modelId}`, 'test')?.id).toBe(modelId);
  expect(child.resolveModel(runtime, 'gpt-5.4-mini', 'test')).toBeUndefined();
  expect(child.resolveModel(runtime, 'claude-sonnet-4-6', 'test')).toBeUndefined();
  await expect(child.updateCredential({ provider: 'openrouter', credential: { type: 'api_key', key: 'wrong-provider' } })).rejects.toThrow('Sign in with ChatGPT');
  const model = runtime.getModel('openai', modelId)!;
  const blocked = await runtime.stream({ ...model, baseUrl: 'https://example.invalid/v1' }, { messages: [] }, {
    fetch: async () => { throw new Error('Unexpected dispatch'); },
  }).result();
  expect(blocked.errorMessage).toContain('Only approved OpenAI Responses models');
});

test('public Responses request keeps ordinary tools without subscription-incompatible fields', async () => {
  const runtime = await setup().child.getModelsRuntime();
  const model = runtime.getModel('openai', modelId) as Model<'openai-responses'>;
  const tool = (name: string) => ({
    name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: false },
  });
  const initial = { messages: [
    { role: 'system', content: 'Instructions', toolsAdded: [tool('read_file')], timestamp: 1 },
    { role: 'user', content: 'Read the file', timestamp: 2 },
    { role: 'system', content: 'More instructions', toolsAdded: [tool('edit_file')], timestamp: 3 },
  ] } satisfies Context;
  const call = { type: 'function_call', name: 'read_file', id: 'fc_fixture', call_id: 'call_fixture', arguments: '{}' };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: call },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: { status: 'completed', output: [call] } },
  ];
  let captured: { url: string; authorization: string | null; body: Record<string, unknown> } | undefined;
  const result = await runtime.stream(model, initial, {
    maxTokens: 2048,
    temperature: 0.8,
    samplingParams: { top_p: 0.9 },
    serviceTier: 'priority',
    cacheRetention: 'long',
    reasoningEffort: 'low',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      captured = { url: request.url, authorization: request.headers.get('authorization'), body: await request.json() };
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  }).result();
  expect(result.stopReason).toBe('toolUse');
  expect(result.content).toEqual([expect.objectContaining({ type: 'toolCall', id: 'call_fixture|fc_fixture', name: 'read_file' })]);
  expect(captured?.url).toBe('https://api.openai.com/v1/responses');
  expect(captured?.authorization).toBe('Bearer local-fixture-token');
  const body = captured!.body;
  expect(body.store).toBe(false);
  expect(body.stream).toBe(true);
  expect(body.reasoning).toMatchObject({ effort: 'low' });
  for (const key of ['max_output_tokens', 'temperature', 'top_p', 'service_tier', 'prompt_cache_options', 'prompt_cache_retention']) {
    expect(body).not.toHaveProperty(key);
  }
  expect(body).not.toHaveProperty('tools');
  const items = body.input as Array<{ type?: string; role?: string; tools?: Array<{ name: string }> }>;
  expect(items.filter(item => item.type === 'additional_tools').flatMap(item => item.tools)).toEqual([
    expect.objectContaining({ type: 'function', name: 'read_file' }),
    expect.objectContaining({ type: 'function', name: 'edit_file' }),
  ]);
  expect(items.some(item => item.role === 'developer')).toBe(true);
  expect(items.some(item => item.role === 'system')).toBe(false);
  expect(items.map(item => item.type)).not.toContain('configuration_update');
  expect(items.some(item => item.type?.startsWith('tool_search'))).toBe(false);

  let replay: unknown;
  await runtime.stream(model, { messages: [...initial.messages, result, {
    role: 'toolResult', toolCallId: 'call_fixture|fc_fixture', toolName: 'read_file', isError: false,
    content: [{ type: 'text', text: 'Saved content' }], timestamp: 4,
  }] }, {
    fetch: async (input, init) => {
      replay = (await new Request(input, init).json()).input;
      return Response.json({ error: { message: 'Fixture response' } }, { status: 400 });
    },
  }).result();
  expect(replay).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'function_call', call_id: 'call_fixture', name: 'read_file' }),
    expect.objectContaining({ type: 'function_call_output', call_id: 'call_fixture', output: 'Saved content' }),
  ]));
});

test('subscription queries reject explicit output caps and do not report a default cap', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'storyflow-chatgpt-query-'));
  try {
    const { child, config } = setup();
    const modelRuntime = await child.getModelsRuntime();
    const streamSimple = modelRuntime.streamSimple.bind(modelRuntime);
    const requests: Array<Record<string, unknown>> = [];
    modelRuntime.streamSimple = (model, context, options) => streamSimple(model, context, {
      ...options,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe('https://api.openai.com/v1/responses');
        requests.push(await request.json() as Record<string, unknown>);
        return protocolCompletion('openai-responses', model.id);
      },
    });
    const context = {
      config: { ...config, agentDir: cwd },
      modelRuntime, cwd, preferCustomEndpoint: false, debug() {},
    };

    await expect(queryLlmWithEphemeralPiSession({ prompt: 'Say OK', maxTokens: 1024 }, context)).rejects
      .toThrow('maxTokens is not supported with a ChatGPT subscription');
    expect(requests).toHaveLength(0);

    const result = await queryLlmWithEphemeralPiSession({ prompt: 'Say OK', longOutput: true }, context);
    expect(result).toMatchObject({ text: 'OK', status: 'completed', model: modelId, timeoutMs: 300000 });
    expect(result).not.toHaveProperty('maxTokens');
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty('max_output_tokens');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
