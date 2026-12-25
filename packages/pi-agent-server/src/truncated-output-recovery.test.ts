// input: Real Pi sessions and loopback model responses that stop at the output limit
// output: Durable context recovery and request-shape contracts for truncated replies
// pos: Integration seam for Pi's append-only context-edit recovery

import { expect, test } from 'bun:test';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { fixture } from './managed-fallback.fixture.ts';
import { PiEventAdapter } from '../../shared/src/agent/backend/pi/event-adapter.ts';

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
    await f.session.prompt('A request after the recovery turn');
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  }, async (model, index) => {
    turn = index;
    return index === 1 ? completion(model, 'VISIBLE-PARTIAL', 'length') : completion(model, 'SECOND', 'stop');
  });
});

test('consumes truncated output once after switching models', async () => {
  await fixture(async f => {
    await f.session.prompt('First prompt');
    await f.session.waitForIdle();
    await f.session.setModel(f.session.modelRuntime.getModel('fixture', 'deepseek-v4-pro')!);
    await f.session.prompt('After switching models');
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
    await f.session.prompt('After the switched recovery turn');
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  }, (model, index) => Promise.resolve(
    index === 1 ? completion(model, 'VISIBLE-PARTIAL', 'length') : completion(model, 'DONE', 'stop'),
  ));
});

test('does not reinsert a pending truncated response after history editing', async () => {
  await fixture(async f => {
    await f.session.prompt('First prompt');
    await f.session.waitForIdle();
    const assistant = f.session.sessionManager.getEntries().findLast(entry =>
      entry.type === 'message' && entry.message.role === 'assistant',
    );
    expect(assistant?.type).toBe('message');
    if (!assistant || assistant.type !== 'message') throw new Error('Missing assistant entry');
    f.session.sessionManager.appendContextEdit(assistant.id, { content: 'EDITED-HISTORY' });
    f.session.refreshContext();
    await f.session.prompt('After editing history');
    await f.session.waitForIdle();
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(body).toContain('EDITED-HISTORY');
    expect(body).not.toContain('VISIBLE-PARTIAL');
  }, (model, index) => Promise.resolve(
    index === 1 ? completion(model, 'VISIBLE-PARTIAL', 'length') : completion(model, 'DONE', 'stop'),
  ));
});

test('does not reinsert a pending truncated response after manual compaction', async () => {
  await fixture(async f => {
    await f.session.setModel(f.session.modelRuntime.getModel('fixture', 'deepseek-v4-pro')!);
    await f.session.prompt('First prompt');
    await f.session.waitForIdle();
    f.session.sessionManager.appendMessage({
      role: 'user',
      content: 'Manual compaction context ' + 'word '.repeat(35_000),
      timestamp: Date.now(),
    } as any);
    f.session.refreshContext();
    await f.session.compact();
    await f.session.prompt('After manual compaction');
    await f.session.waitForIdle();
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(body).not.toContain('VISIBLE-PARTIAL');
  }, (model, index) => Promise.resolve(
    index === 1 ? completion(model, 'VISIBLE-PARTIAL', 'length') : completion(model, 'DONE', 'stop'),
  ), undefined, { candidateContext: 50_000 });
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
    expect(JSON.stringify(f.requests.at(-1)!.body).match(/VISIBLE-PARTIAL/g)).toBeNull();
  }, (model, index) => {
    if (index === 1) return Promise.resolve(completion(model, 'VISIBLE-PARTIAL', 'length'));
    if (index === 2) return Promise.resolve(completion(model, 'COMPACTION-SUMMARY', 'stop'));
    return Promise.resolve(completion(model, 'RECOVERED', 'stop'));
  });
});

test('restores a truncated response after an aborted automatic compaction without an error', async () => {
  await fixture(async f => {
    const adapter = new PiEventAdapter();
    adapter.startTurn();
    const productErrors: string[] = [];
    f.session.subscribe(event => {
      if (event.type === 'compaction_start') queueMicrotask(() => f.session.abortCompaction());
      for (const projected of adapter.adaptEvent(event as any)) {
        if (projected.type === 'error') productErrors.push(projected.message);
      }
    });
    await f.session.prompt('Earlier context '.repeat(12_000));
    await f.session.waitForIdle();
    const continuationRequestIndex = f.requests.length;
    adapter.startTurn();
    await f.session.prompt('继续');
    await f.session.waitForIdle();
    const continuationRequests = f.requests.slice(continuationRequestIndex);
    expect(continuationRequests).toHaveLength(1);
    const body = JSON.stringify(continuationRequests[0]!.body);
    expect(body.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
    expect(body).toContain('继续');
    expect(productErrors.filter(error => error.includes('Truncated response recovery failed'))).toHaveLength(0);
  }, (model, index) => {
    if (index === 1) return Promise.resolve(completion(model, 'VISIBLE-PARTIAL', 'length'));
    return Promise.resolve(completion(model, index === 2 ? 'COMPACTION-SUMMARY' : 'DONE', 'stop'));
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
