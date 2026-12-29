import { expect, test } from 'bun:test';
import { formatLlmQueryFailure } from '../llm-tool.ts';
import { fixture } from '../../../../pi-agent-server/src/managed-fallback.fixture.ts';
import { queryLlmWithEphemeralPiSession } from '../../../../pi-agent-server/src/ephemeral-llm-query.ts';

function response(text: string, reason = 'stop', thinkingOnly = false) {
  const chunk = (delta: object, finish_reason: string | null) => ({
    id: 'query', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4-flash',
    choices: [{ index: 0, delta, finish_reason }],
    usage: { prompt_tokens: 12, completion_tokens: reason === 'length' ? 8192 : 5, total_tokens: reason === 'length' ? 8204 : 17 },
  });
  return new Response([chunk({ role: 'assistant', ...(thinkingOnly ? { reasoning_content: 'Only reasoning, no final answer' } : { content: text }) }, null), chunk({}, reason)]
    .map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

function context(f: Parameters<Parameters<typeof fixture>[0]>[0]) {
  return { config: { ...f.config, miniModel: 'deepseek-v4-flash', thinkingLevel: 'max',
    piAuth: { provider: 'fixture' } } as never,
    cwd: f.root, modelRuntime: f.session.modelRuntime, preferCustomEndpoint: false, debug() {},
  };
}

test('formats a real length result with partial output and effective budgets', async () => {
  await fixture(async f => {
    const result = await queryLlmWithEphemeralPiSession({ prompt: 'Write', maxTokens: 3000 }, context(f));
    expect(result).toMatchObject({
      status: 'incomplete', stopReason: 'length', text: 'partial answer',
      maxTokens: 3000, outputTokens: 8192, warning: 'Model output is incomplete.',
    });
    const formatted = formatLlmQueryFailure(result);
    expect(formatted).toContain('stopReason=length');
    expect(formatted).toContain('maxTokens=3000');
    expect(formatted).toContain('outputTokens=8192');
    expect(formatted).toContain('Partial output:\npartial answer');
  }, () => response('partial answer', 'length'));
});

for (const reason of ['length', 'stop']) {
  test(`formats a real reasoning-only ${reason} result with its stop reason`, async () => {
    await fixture(async f => {
      const result = await queryLlmWithEphemeralPiSession({ prompt: 'Extract', maxTokens: 3000 }, context(f));
      expect(result).toMatchObject({
        status: 'incomplete', stopReason: reason, text: '', maxTokens: 3000,
        outputTokens: reason === 'length' ? 8192 : 5, warning: 'Model output is incomplete.',
      });
      const formatted = formatLlmQueryFailure(result);
      expect(formatted).toContain(`stopReason=${reason}`);
      expect(formatted).toContain('maxTokens=3000');
      expect(formatted).toContain(`outputTokens=${reason === 'length' ? 8192 : 5}`);
    }, () => response('', reason, true));
  });
}

test('formats a real schema result truncated at length without losing diagnostics', async () => {
  await fixture(async f => {
    const result = await queryLlmWithEphemeralPiSession({
      prompt: 'Extract',
      maxTokens: 8000,
      outputSchema: { type: 'object', properties: { items: { type: 'array' } }, required: ['items'] },
    }, context(f));
    expect(result).toMatchObject({
      status: 'incomplete', stopReason: 'length', text: '{"items":[',
      maxTokens: 8000, outputTokens: 8192, warning: 'Model output is incomplete.',
    });
    const formatted = formatLlmQueryFailure(result);
    expect(formatted).toContain('stopReason=length');
    expect(formatted).toContain('maxTokens=8000');
    expect(formatted).toContain('outputTokens=8192');
  }, () => response('{"items":[', 'length'));
});

test('formats a real schema validation failure with the same diagnostics', async () => {
  await fixture(async f => {
    const result = await queryLlmWithEphemeralPiSession({
      prompt: 'Extract',
      maxTokens: 8000,
      outputSchema: { type: 'object', properties: { items: { type: 'array' } }, required: ['items'] },
    }, context(f));
    expect(result.status).toBe('failed');
    expect(result.warning).toContain('schema');
    const formatted = formatLlmQueryFailure(result);
    expect(formatted).toContain('stopReason=stop');
    expect(formatted).toContain('maxTokens=8000');
    expect(formatted).toContain('outputTokens=5');
    expect(formatted).toContain('schema');
  }, () => response('not JSON', 'stop'));
});
