// input: Real Pi sessions and loopback model responses that stop at the output limit
// output: Durable context recovery and request-shape contracts for truncated replies
// pos: Integration seam for Pi's append-only context-edit recovery

import { expect, test } from 'bun:test';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { fixture } from './managed-fallback.fixture.ts';

function completion(model: string, text: string, reason: 'stop' | 'length', output = 1): Response {
  const chunk = (delta: object, finish_reason: string | null, usage?: object) => ({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason }],
    ...(usage ? { usage } : {}),
  });
  return new Response(
    [
      chunk({ role: 'assistant', content: text }, null),
      chunk({}, reason, { prompt_tokens: 1, completion_tokens: output, total_tokens: output + 1 }),
    ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function responsesLength(
  model: string,
  output: { text?: string; thinking?: string; call?: { id: string; name: string } },
  status: 'incomplete' | 'completed' = 'incomplete',
): Response {
  const items: object[] = [];
  if (output.thinking) items.push({
    type: 'reasoning',
    id: 'reasoning-fixture',
    summary: [{ type: 'summary_text', text: output.thinking }],
  });
  if (output.call) items.push({
    type: 'function_call',
    id: 'function-fixture',
    call_id: output.call.id,
    name: output.call.name,
    arguments: '{}',
    status: 'completed',
  });
  if (output.text) items.push({
    type: 'message',
    id: 'message-fixture',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: output.text, annotations: [] }],
  });
  const events = [
    { type: 'response.created', response: { id: 'fixture', status: 'in_progress' } },
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item },
      { type: 'response.output_item.done', output_index, item },
    ]),
    {
      type: 'response.completed',
      response: {
        id: 'fixture',
        status,
        ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        model,
        output: items,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
  return new Response(
    events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('restores a removed length response exactly once in the next arbitrary request', async () => {
  let turn = 0;
  await fixture(async f => {
    await f.session.prompt('First prompt');
    await f.session.waitForIdle();
    expect(turn).toBe(1);

    await f.session.prompt('A completely new request');
    await f.session.waitForIdle();
    expect(turn).toBe(2);
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(body.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
    expect(body).toContain('A completely new request');
  }, async (model, index) => {
    turn = index;
    return index === 1 ? completion(model, 'VISIBLE-PARTIAL', 'length') : completion(model, 'SECOND', 'stop');
  });
});

test('does not duplicate output that reached the configured limit exactly', async () => {
  await fixture(async f => {
    await f.session.prompt('Exact limit');
    await f.session.waitForIdle();
    await f.session.prompt('Next request');
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/EXACT-LIMIT/g)).toHaveLength(1);
  }, (model, index) => Promise.resolve(
    index === 1
      ? completion(model, 'EXACT-LIMIT', 'length', 8192)
      : completion(model, 'DONE', 'stop'),
  ));
});

test('keeps a durable replacement after reload and reopening', async () => {
  await fixture(async f => {
    await f.session.prompt('First prompt');
    await f.session.waitForIdle();
    await f.session.reload();
    await f.session.prompt('After reload');
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
    const reopened = await f.reopenSession();
    await reopened.prompt('After reopening');
    await reopened.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  }, (model, index) => Promise.resolve(
    index === 1 ? completion(model, 'VISIBLE-PARTIAL', 'length') : completion(model, 'DONE', 'stop'),
  ), undefined, { persistent: true });
});

test('does not restore a response when Pi compacts and retries successfully', async () => {
  const largePrompt = 'Earlier context '.repeat(12_000);
  await fixture(async f => {
    await f.session.prompt(largePrompt);
    await f.session.waitForIdle();
    await f.session.prompt('After native recovery');
    await f.session.waitForIdle();
    expect(f.requests.length).toBeGreaterThanOrEqual(4);
    const requestBodies = f.requests.map(request => JSON.stringify(request.body));
    const summaryRequests = requestBodies.filter(body => body.includes('context summarization assistant'));
    expect(summaryRequests.length).toBeGreaterThanOrEqual(1);
    expect(summaryRequests.every(body => body.match(/VISIBLE-PARTIAL/g) === null)).toBe(true);
    expect(requestBodies.slice(2).every(body => body.match(/VISIBLE-PARTIAL/g) === null)).toBe(true);
  }, (model, index) => {
    if (index === 1) return Promise.resolve(completion(model, 'VISIBLE-PARTIAL', 'length'));
    if (index === 2) return Promise.resolve(completion(model, 'COMPACTION-SUMMARY', 'stop'));
    return Promise.resolve(completion(model, 'RECOVERED', 'stop'));
  });
});

test('keeps a truncated tool-call response structurally valid', async () => {
  const lookup = defineTool({
    name: 'lookup',
    label: 'lookup',
    description: 'Fixture lookup',
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'LOOKUP' }], details: {} }),
  });
  await fixture(async f => {
    await f.session.prompt('Tool truncation');
    await f.session.waitForIdle();
    await f.session.prompt('Next tool-safe request');
    await f.session.waitForIdle();
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(body.match(/VISIBLE-TOOL/g)).toHaveLength(1);
    expect(body).toContain('PRIVATE-THOUGHT');
    expect(body).toContain('call-tool');
    expect(f.session.messages.some(message => message.role === 'assistant' && message.stopReason === 'error')).toBe(false);
  }, (model, index) => Promise.resolve(
    index === 1
      ? responsesLength(model, { thinking: 'PRIVATE-THOUGHT', call: { id: 'call-tool', name: 'lookup' }, text: 'VISIBLE-TOOL' })
      : responsesLength(model, { text: 'DONE' }, 'completed'),
  ), undefined, { api: 'openai-responses', tools: [lookup] });
});

test('restores stopped truncation before a continuation with tool calls in every request', async () => {
  const lookup = defineTool({
    name: 'lookup',
    label: 'lookup',
    description: 'Fixture lookup',
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'LOOKUP' }], details: {} }),
  });
  let stopped = false;
  let continuationResponses = 0;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt('ORIGINAL-USER '.concat('Earlier context '.repeat(12_000)));
    await f.session.waitForIdle();
    expect(stopped).toBe(true);

    await f.session.reload();
    const beforeContinuation = f.requests.length;
    await f.session.prompt('Continue with tool');
    await f.session.waitForIdle();
    const continuationRequests = f.requests.slice(beforeContinuation);
    expect(continuationRequests.length).toBeGreaterThanOrEqual(2);
    for (const request of continuationRequests) {
      const body = JSON.stringify(request.body);
      expect(body.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
      const originalUser = body.indexOf('ORIGINAL-USER');
      const restored = body.indexOf('VISIBLE-PARTIAL');
      const continuation = body.indexOf('Continue with tool');
      expect(originalUser).toBeGreaterThanOrEqual(0);
      expect(originalUser).toBeLessThan(restored);
      expect(restored).toBeLessThan(continuation);
    }
  }, async (model, index, body) => {
    const serialized = JSON.stringify(body);
    if (index === 1) return responsesLength(model, { text: 'VISIBLE-PARTIAL' });
    if (serialized.includes('context summarization assistant')) {
      await new Promise(resolve => setTimeout(resolve, 100));
      return responsesLength(model, { text: 'COMPACTION-SUMMARY' }, 'completed');
    }
    continuationResponses++;
    return continuationResponses === 1
      ? responsesLength(model, { call: { id: 'call-tool', name: 'lookup' }, text: 'TOOL-ANSWER' }, 'completed')
      : responsesLength(model, { text: 'DONE' }, 'completed');
  }, undefined, { api: 'openai-responses', tools: [lookup], persistent: true });
});

test('keeps both stopped truncations exactly once after continuing and stopping again', async () => {
  let stopCount = 0;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && stopCount < 2) {
        stopCount++;
        void f.session.abort();
      }
    });
    await f.session.prompt('ORIGINAL-USER '.concat('Earlier context '.repeat(12_000)));
    await f.session.waitForIdle();
    expect(stopCount).toBe(1);

    await f.session.reload();
    await f.session.prompt('Continue once');
    await f.session.waitForIdle();
    await f.session.prompt('Continue twice '.concat('Additional context '.repeat(12_000)));
    await f.session.waitForIdle();
    expect(stopCount).toBe(2);
    const padding = [...f.session.sessionManager.getBranch()].reverse().find(entry =>
      entry.type === 'message' && entry.message.role === 'user' && JSON.stringify(entry.message).includes('Additional context'),
    );
    if (padding?.type === 'message') f.session.sessionManager.appendContextEdit(padding.id, null);

    await f.session.reload();
    await f.session.prompt('Final continue');
    await f.session.waitForIdle();
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(body.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
    expect(body.match(/SECOND-PARTIAL/g)).toHaveLength(1);
  }, async (model, index, requestBody) => {
    const body = JSON.stringify(requestBody);
    if (index === 2 || index === 5) await new Promise(resolve => setTimeout(resolve, 100));
    if (index === 1) return completion(model, 'VISIBLE-PARTIAL', 'length');
    if (body.includes('context summarization assistant')) {
      await new Promise(resolve => setTimeout(resolve, 100));
      return completion(model, 'COMPACTION-SUMMARY', 'stop');
    }
    if (body.includes('Continue twice')) return completion(model, 'SECOND-PARTIAL', 'length');
    if (body.includes('Continue once')) return completion(model, 'FIRST-DONE', 'stop');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true });
});

test('drops a thinking-only truncated response without creating an invalid request', async () => {
  await fixture(async f => {
    await f.session.prompt('Thinking truncation');
    await f.session.waitForIdle();
    await f.session.prompt('Next thinking-safe request');
    await f.session.waitForIdle();
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(body).toContain('Next thinking-safe request');
    expect(body).not.toContain('PRIVATE-THOUGHT');
  }, (model, index) => Promise.resolve(
    index === 1
      ? responsesLength(model, { thinking: 'PRIVATE-THOUGHT' })
      : responsesLength(model, { text: 'DONE' }, 'completed'),
  ), undefined, { api: 'openai-responses' });
});

test('reproduces #616 when session.abort stops automatic compaction before settle', async () => {
  let stopped = false;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt('Earlier context '.repeat(12_000));
    await f.session.waitForIdle();
    expect(stopped).toBe(true);

    await f.session.reload();
    await f.session.prompt('Continue after stop');
    await f.session.waitForIdle();
    const firstContinuation = JSON.stringify(f.requests.at(-1)!.body);
    expect(firstContinuation.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);

    await f.session.prompt('Continue one more time');
    await f.session.waitForIdle();
    const secondContinuation = JSON.stringify(f.requests.at(-1)!.body);
    expect(secondContinuation.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  }, async (model, index) => {
    if (index === 1) return completion(model, 'VISIBLE-PARTIAL', 'length');
    if (index === 2) await new Promise(resolve => setTimeout(resolve, 100));
    return completion(model, index === 2 ? 'COMPACTION-SUMMARY' : 'DONE', 'stop');
  }, undefined, { persistent: true });
});

test('keeps an aborted truncated response in the retained range after manual compaction', async () => {
  let stopped = false;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt('Earlier context '.repeat(12_000));
    await f.session.waitForIdle();
    expect(stopped).toBe(true);

    await f.session.compact();
    const compactionBodies = f.requests.slice(1).map(request => JSON.stringify(request.body));
    expect(compactionBodies.some(body => body.includes('VISIBLE-PARTIAL'))).toBe(false);
    await f.session.prompt('After manual compaction');
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  }, async (model, index) => {
    if (index === 1) return completion(model, 'VISIBLE-PARTIAL', 'length');
    return completion(model, index === 2 ? 'MANUAL-SUMMARY' : 'DONE', 'stop');
  }, undefined, { persistent: true });
});

test('does not resurrect an aborted truncated response after a history edit', async () => {
  let stopped = false;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt('Earlier context '.repeat(12_000));
    await f.session.waitForIdle();
    expect(stopped).toBe(true);

    const assistant = f.session.sessionManager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'assistant');
    expect(assistant?.type).toBe('message');
    if (assistant?.type === 'message') f.session.sessionManager.appendContextEdit(assistant.id, null);
    await f.session.reload();
    await f.session.prompt('After history edit');
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toBeNull();
  }, async (model, index) => {
    if (index === 1) return completion(model, 'VISIBLE-PARTIAL', 'length');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true });
});

test('keeps an aborted truncated response through a model switch', async () => {
  let stopped = false;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt('Earlier context '.repeat(12_000));
    await f.session.waitForIdle();
    expect(stopped).toBe(true);

    await f.session.cycleModel();
    await f.session.reload();
    await f.session.prompt('After model switch');
    await f.session.waitForIdle();
    const request = f.requests.at(-1)!;
    expect(request.model).toBe('deepseek-v4-pro');
    expect(JSON.stringify(request.body).match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  }, async (model, index) => {
    if (index === 1) return completion(model, 'VISIBLE-PARTIAL', 'length');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true });
});
