// input: Real Pi sessions and loopback model responses that stop at the output limit
// output: Durable context recovery and request-shape contracts for truncated replies
// pos: Integration seam for Pi's append-only context-edit recovery

import { expect, test } from 'bun:test';
import { Type } from 'typebox';
import { type AgentSession, defineTool, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { fixture } from './managed-fallback.fixture.ts';

function completion(model: string, text: string, reason: 'stop' | 'length', output = 1, input = 1): Response {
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
      chunk({}, reason, { prompt_tokens: input, completion_tokens: output, total_tokens: output + input }),
    ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function compactionFailure(): Response {
  return Response.json({ error: { message: 'summary rejected' } }, { status: 400 });
}

function responsesLength(
  model: string,
  output: { text?: string; thinking?: string; cipher?: string; call?: { id: string; name: string } },
  status: 'incomplete' | 'completed' = 'incomplete',
): Response {
  const items: object[] = [];
  if (output.cipher) items.push({ type: 'reasoning', id: 'rs_fixture', summary: [], encrypted_content: output.cipher });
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

function occurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

function expectRecoveryPosition(body: string, user: string, recovery: string, continuation: string): void {
  expect(occurrences(body, recovery)).toBe(1);
  const userIndex = body.indexOf(user);
  const recoveryIndex = body.indexOf(recovery);
  const continuationIndex = body.indexOf(continuation);
  expect(userIndex).toBeGreaterThanOrEqual(0);
  expect(userIndex).toBeLessThan(recoveryIndex);
  expect(recoveryIndex).toBeLessThan(continuationIndex);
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

test('keeps a stopped response through threshold compaction, restart, and the next round', async () => {
  const history = 'HISTORY '.repeat(50_000);
  let shouldStop = false;
  let stopped = 0;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && shouldStop && stopped === 0) {
        stopped++;
        void f.session.abort();
      }
    });
    for (const user of ['HISTORY-USER-1', 'HISTORY-USER-2', 'HISTORY-USER-3']) {
      await f.session.prompt(`${user} ${'question '.repeat(2_000)}`);
      await f.session.waitForIdle();
    }
    shouldStop = true;
    await f.session.prompt(`P-USER ${'current question '.repeat(2_000)}`);
    await f.session.waitForIdle();
    expect(stopped).toBe(1);

    await f.session.reload();
    await f.session.prompt('CONTINUE-ONE');
    await f.session.waitForIdle();
    const first = f.requests.map(request => JSON.stringify(request.body)).findLast(body =>
      body.includes('CONTINUE-ONE') && !body.includes('context summarization assistant'),
    );
    expect(first).toBeDefined();
    expectRecoveryPosition(first!, 'P-USER', 'VISIBLE-PARTIAL', 'CONTINUE-ONE');
    expect(f.requests.map(request => JSON.stringify(request.body)).some(body => body.includes('context summarization assistant'))).toBe(true);

    await f.session.reload();
    await f.session.prompt('CONTINUE-TWO');
    await f.session.waitForIdle();
    const second = f.requests.map(request => JSON.stringify(request.body)).findLast(body =>
      body.includes('CONTINUE-TWO') && !body.includes('context summarization assistant'),
    );
    expect(second).toBeDefined();
    expectRecoveryPosition(second!, 'P-USER', 'VISIBLE-PARTIAL', 'CONTINUE-TWO');
    const markers = f.session.sessionManager.getBranch().filter(entry =>
      entry.type === 'custom' && entry.customType === 'storyflow-truncated-output-recovery',
    );
    expect(markers).toHaveLength(1);
  }, async (model, _index, requestBody) => {
    const body = JSON.stringify(requestBody);
    if (body.includes('context summarization assistant')) return completion(model, 'SUMMARY', 'stop');
    if (body.includes('CONTINUE-ONE') || body.includes('CONTINUE-TWO')) return completion(model, 'DONE', 'stop');
    if (body.includes('P-USER')) return completion(model, 'VISIBLE-PARTIAL', 'length');
    if (body.includes('HISTORY-USER-1')) return completion(model, history, 'stop');
    if (body.includes('HISTORY-USER-2')) return completion(model, history, 'stop');
    if (body.includes('HISTORY-USER-3')) return completion(model, history, 'stop');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true, contextWindow: 60_000 });
});

test('keeps recovery after an unmarked ordinary compaction failure during queued tool continuation', async () => {
  const lookup = defineTool({
    name: 'big',
    label: 'big',
    description: 'Large fixture output',
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'TOOLOUT '.repeat(40_000) }], details: {} }),
  });
  let activeSession: import('@earendil-works/pi-coding-agent').AgentSession | undefined;
  let summaryCount = 0;
  let toolResponses = 0;
  const failures: boolean[] = [];
  const observeCompactionFailure = (pi: import('@earendil-works/pi-coding-agent').ExtensionAPI) => {
    pi.on('session_compact_failed', event => failures.push(event.aborted));
  };
  await fixture(async f => {
    activeSession = f.session;
    await f.session.prompt(`U1-ASK ${'xyz '.repeat(25_000)}`);
    await f.session.waitForIdle();
    expect(summaryCount).toBeGreaterThanOrEqual(2);
    expect(failures.length).toBeGreaterThanOrEqual(2);
    expect(failures.every(aborted => aborted === false)).toBe(true);
    expect(f.session.sessionManager.getBranch().some(entry =>
      entry.type === 'custom' && entry.customType === 'storyflow-truncated-output-recovery',
    )).toBe(false);
    f.session.setAutoCompactionEnabled(false);

    const continuationRequests = () => f.requests.map(request => JSON.stringify(request.body)).filter(body =>
      !body.includes('context summarization assistant') &&
      (body.includes('U2-STEER') || body.includes('U3-NEXT') || body.includes('U4-NEXT')),
    );
    for (const body of continuationRequests()) expect(occurrences(body, 'P1-VISIBLE')).toBe(1);

    await f.session.prompt('U3-NEXT');
    await f.session.waitForIdle();
    expect(occurrences(JSON.stringify(f.requests.at(-1)!.body), 'P1-VISIBLE')).toBe(1);
    await f.session.reload();
    await f.session.prompt('U4-NEXT');
    await f.session.waitForIdle();
    expect(occurrences(JSON.stringify(f.requests.at(-1)!.body), 'P1-VISIBLE')).toBe(1);
    for (const body of continuationRequests()) expect(occurrences(body, 'P1-VISIBLE')).toBe(1);
  }, async (model, index, body) => {
    const serialized = JSON.stringify(body);
    if (serialized.includes('context summarization assistant')) {
      summaryCount++;
      if (summaryCount === 1) void activeSession?.steer('U2-STEER');
      return compactionFailure();
    }
    if (index === 1) return responsesLength(model, { text: 'P1-VISIBLE' });
    if (serialized.includes('U2-STEER')) {
      toolResponses++;
      return toolResponses <= 2
        ? responsesLength(model, { call: { id: `call-tool-${toolResponses}`, name: 'big' }, text: `CALLTEXT${toolResponses}` }, 'completed')
        : responsesLength(model, { text: 'ANS9' }, 'completed');
    }
    return responsesLength(model, { text: 'ANS9' }, 'completed');
  }, observeCompactionFailure, {
    api: 'openai-responses',
    tools: [lookup],
    persistent: true,
    contextWindow: 82_000,
    maxRetries: 0,
  });
});

test('summarizes a stopped response once when it falls in the compacted range', async () => {
  const history = 'LATER-HISTORY '.repeat(50_000);
  let stopped = false;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt(`P-USER ${'initial context '.repeat(12_000)}`);
    await f.session.waitForIdle();
    expect(stopped).toBe(true);
    await f.session.reload();
    for (const user of ['LATER-USER-1', 'LATER-USER-2']) {
      await f.session.prompt(user);
      await f.session.waitForIdle();
    }
    const beforeCompact = f.requests.length;
    await f.session.compact();
    const summaryBodies = f.requests.slice(beforeCompact).map(request => JSON.stringify(request.body))
      .filter(body => body.includes('context summarization assistant'));
    expect(summaryBodies.length).toBeGreaterThanOrEqual(1);
    const summary = summaryBodies.join('\n');
    expect(occurrences(summary, 'VISIBLE-PARTIAL')).toBe(1);
    expect(summary.indexOf('P-USER')).toBeLessThan(summary.indexOf('VISIBLE-PARTIAL'));

    await f.session.prompt('AFTER-COMPACTION');
    await f.session.waitForIdle();
    expect(occurrences(JSON.stringify(f.requests.at(-1)!.body), 'VISIBLE-PARTIAL')).toBe(0);
  }, async (model, _index, requestBody) => {
    const body = JSON.stringify(requestBody);
    if (body.includes('context summarization assistant')) return completion(model, 'SUMMARY', 'stop');
    if (body.includes('AFTER-COMPACTION')) return completion(model, 'DONE', 'stop');
    if (body.includes('LATER-USER-2')) return completion(model, history, 'stop');
    if (body.includes('LATER-USER-1')) return completion(model, history, 'stop');
    if (body.includes('P-USER')) return completion(model, 'VISIBLE-PARTIAL', 'length');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true });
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

test('marks recovery when the second queued compaction is stopped', async () => {
  const lookup = defineTool({
    name: 'big',
    label: 'big',
    description: 'Large fixture output',
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'TOOLOUT '.repeat(40_000) }], details: {} }),
  });
  let activeSession: import('@earendil-works/pi-coding-agent').AgentSession | undefined;
  let summaryCount = 0;
  let toolResponses = 0;
  const failures: boolean[] = [];
  const observeCompaction = (pi: import('@earendil-works/pi-coding-agent').ExtensionAPI) => {
    pi.on('session_compact_failed', event => failures.push(event.aborted));
  };
  await fixture(async f => {
    activeSession = f.session;
    await f.session.prompt(`U1-ASK ${'xyz '.repeat(25_000)}`);
    await f.session.waitForIdle();
    expect(summaryCount).toBeGreaterThanOrEqual(2);
    expect(failures.some(aborted => aborted === false)).toBe(true);
    expect(failures.some(aborted => aborted === true)).toBe(true);
    const markers = () => f.session.sessionManager.getBranch().filter(entry =>
      entry.type === 'custom' && entry.customType === 'storyflow-truncated-output-recovery',
    );
    expect(markers()).toHaveLength(1);
    f.session.setAutoCompactionEnabled(false);

    await f.session.prompt('U3-NEXT');
    await f.session.waitForIdle();
    expect(occurrences(JSON.stringify(f.requests.at(-1)!.body), 'P1-VISIBLE')).toBe(1);
    await f.session.reload();
    await f.session.prompt('U4-NEXT');
    await f.session.waitForIdle();
    expect(occurrences(JSON.stringify(f.requests.at(-1)!.body), 'P1-VISIBLE')).toBe(1);
    const continuationRequests = f.requests.map(request => JSON.stringify(request.body)).filter(body =>
      !body.includes('context summarization assistant') &&
      (body.includes('U2-STEER') || body.includes('U3-NEXT') || body.includes('U4-NEXT')),
    );
    for (const body of continuationRequests) expect(occurrences(body, 'P1-VISIBLE')).toBe(1);
  }, async (model, index, body) => {
    const serialized = JSON.stringify(body);
    if (serialized.includes('context summarization assistant')) {
      summaryCount++;
      if (summaryCount === 1) void activeSession?.steer('U2-STEER');
      if (summaryCount === 2) void activeSession?.abort();
      return compactionFailure();
    }
    if (index === 1) return responsesLength(model, { text: 'P1-VISIBLE' });
    if (serialized.includes('U2-STEER')) {
      toolResponses++;
      return toolResponses <= 2
        ? responsesLength(model, { call: { id: `call-tool-${toolResponses}`, name: 'big' }, text: `CALLTEXT${toolResponses}` }, 'completed')
        : responsesLength(model, { text: 'ANS9' }, 'completed');
    }
    return responsesLength(model, { text: 'ANS9' }, 'completed');
  }, observeCompaction, {
    api: 'openai-responses',
    tools: [lookup],
    persistent: true,
    contextWindow: 82_000,
    maxRetries: 0,
  });
});

test('keeps a marked recovery through an ordinary compaction failure during tool continuation', async () => {
  const lookup = defineTool({
    name: 'big',
    label: 'big',
    description: 'Large fixture output',
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'TOOLOUT '.repeat(40_000) }], details: {} }),
  });
  let stopInitialCompaction = true;
  let toolResponses = 0;
  const failures: boolean[] = [];
  const observeCompaction = (pi: import('@earendil-works/pi-coding-agent').ExtensionAPI) => {
    pi.on('session_compact_failed', event => failures.push(event.aborted));
  };
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && stopInitialCompaction) {
        stopInitialCompaction = false;
        void f.session.abort();
      }
    });
    await f.session.prompt(`U1-ASK ${'xyz '.repeat(25_000)}`);
    await f.session.waitForIdle();
    const markers = () => f.session.sessionManager.getBranch().filter(entry =>
      entry.type === 'custom' && entry.customType === 'storyflow-truncated-output-recovery',
    );
    expect(markers()).toHaveLength(1);

    await f.session.prompt('U2-CONT');
    await f.session.waitForIdle();
    expect(failures.some(aborted => aborted === false)).toBe(true);
    const continuationRequests = f.requests.map(request => JSON.stringify(request.body)).filter(body =>
      !body.includes('context summarization assistant') && body.includes('U2-CONT'),
    );
    expect(continuationRequests.length).toBeGreaterThanOrEqual(2);
    for (const body of continuationRequests) expect(occurrences(body, 'P1-VISIBLE')).toBe(1);

    f.session.setAutoCompactionEnabled(false);
    await f.session.prompt('U3-NEXT');
    await f.session.waitForIdle();
    expect(occurrences(JSON.stringify(f.requests.at(-1)!.body), 'P1-VISIBLE')).toBe(1);
  }, async (model, index, body) => {
    const serialized = JSON.stringify(body);
    if (serialized.includes('context summarization assistant')) return compactionFailure();
    if (index === 1) return responsesLength(model, { text: 'P1-VISIBLE' });
    if (serialized.includes('U2-CONT')) {
      toolResponses++;
      return toolResponses <= 3
        ? responsesLength(model, { call: { id: `call-tool-${toolResponses}`, name: 'big' }, text: `CALLTEXT${toolResponses}` }, 'completed')
        : responsesLength(model, { text: 'ANS9' }, 'completed');
    }
    return responsesLength(model, { text: 'ANS9' }, 'completed');
  }, observeCompaction, {
    api: 'openai-responses',
    tools: [lookup],
    persistent: true,
    contextWindow: 82_000,
    maxRetries: 0,
  });
});

test('does not duplicate recovery when projection already contains the target text', async () => {
  let prepared = false;
  const restoreTargetInProjection = (pi: import('@earendil-works/pi-coding-agent').ExtensionAPI) => {
    pi.on('before_agent_start', (_event, context) => {
      if (prepared) return;
      const target = context.sessionManager.getBranch().find(entry =>
        entry.type === 'message' && entry.message.role === 'assistant' && JSON.stringify(entry.message).includes('VISIBLE-PARTIAL'),
      );
      if (target?.type === 'message') {
        context.sessionManager.appendContextEdit(target.id, {
          content: [{ type: 'text', text: 'VISIBLE-PARTIAL' }],
        });
        prepared = true;
      }
    });
  };
  await fixture(async f => {
    let stopped = false;
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt('PROJECTION-USER '.concat('Earlier context '.repeat(12_000)));
    await f.session.waitForIdle();
    await f.session.reload();
    await f.session.prompt('Projection already restored');
    await f.session.waitForIdle();
    expect(prepared).toBe(true);
    expect(occurrences(JSON.stringify(f.requests.at(-1)!.body), 'VISIBLE-PARTIAL')).toBe(1);
  }, async (model, index) => Promise.resolve(
    index === 1
      ? completion(model, 'VISIBLE-PARTIAL', 'length')
      : completion(model, 'DONE', 'stop'),
  ), restoreTargetInProjection, { persistent: true });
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

test('matches the stopped response by identity when an earlier answer shares its timestamp', async () => {
  let stopped = false;
  let timestampAligned = false;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'message_end' && event.message.role === 'assistant' &&
        JSON.stringify(event.message).includes('VISIBLE-SAME-TIME')) {
        const earlier = f.session.sessionManager.getBranch().find(entry =>
          entry.type === 'message' && entry.message.role === 'assistant' &&
          JSON.stringify(entry.message).includes('EARLIER-ANSWER'),
        );
        if (earlier?.type === 'message') {
          earlier.message.timestamp = event.message.timestamp;
          timestampAligned = true;
        }
      }
      if (event.type === 'compaction_start' && !stopped) {
        stopped = true;
        void f.session.abort();
      }
    });
    await f.session.prompt('EARLIER-USER');
    await f.session.waitForIdle();
    await f.session.prompt(`P-SAME-TIME ${'current context '.repeat(12_000)}`);
    await f.session.waitForIdle();
    expect(stopped).toBe(true);
    expect(timestampAligned).toBe(true);
    await f.session.reload();
    await f.session.prompt('CONTINUE-SAME-TIME');
    await f.session.waitForIdle();
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(occurrences(body, 'VISIBLE-SAME-TIME')).toBe(1);
    expect(body.indexOf('P-SAME-TIME')).toBeLessThan(body.indexOf('VISIBLE-SAME-TIME'));
    expect(body.indexOf('VISIBLE-SAME-TIME')).toBeLessThan(body.indexOf('CONTINUE-SAME-TIME'));
  }, async (model, _index, requestBody) => {
    const body = JSON.stringify(requestBody);
    if (body.includes('context summarization assistant')) {
      await new Promise(resolve => setTimeout(resolve, 100));
      return completion(model, 'SUMMARY', 'stop');
    }
    if (body.includes('CONTINUE-SAME-TIME')) return completion(model, 'DONE', 'stop');
    if (body.includes('P-SAME-TIME')) return completion(model, 'VISIBLE-SAME-TIME', 'length');
    return completion(model, 'EARLIER-ANSWER', 'stop');
  }, undefined, { persistent: true });
});

test('persists the marker when the user aborts a willRetry compaction', async () => {
  let sawWillRetry = false;
  const abortRetryCompaction = (pi: import('@earendil-works/pi-coding-agent').ExtensionAPI) => {
    pi.on('session_before_compact', (event, context) => {
      if (event.willRetry) {
        sawWillRetry = true;
        context.abort();
      }
    });
  };
  await fixture(async f => {
    await f.session.prompt(`WILL-RETRY-USER ${'overflow context '.repeat(12_000)}`);
    await f.session.waitForIdle();
    expect(sawWillRetry).toBe(true);
    await f.session.reload();
    await f.session.prompt('WILL-RETRY-CONTINUE');
    await f.session.waitForIdle();
    const body = JSON.stringify(f.requests.at(-1)!.body);
    expect(occurrences(body, 'WILL-RETRY-PARTIAL')).toBe(1);
  }, async (model, _index, requestBody) => {
    const body = JSON.stringify(requestBody);
    if (body.includes('context summarization assistant')) {
      await new Promise(resolve => setTimeout(resolve, 100));
      return completion(model, 'SUMMARY', 'stop');
    }
    if (body.includes('WILL-RETRY-CONTINUE')) return completion(model, 'DONE', 'stop');
    return completion(model, 'WILL-RETRY-PARTIAL', 'length');
  }, abortRetryCompaction, { persistent: true });
});

test('keeps multiple summarized recoveries in turn order', async () => {
  let stopCount = 0;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && stopCount < 2) {
        stopCount++;
        void f.session.abort();
      }
    });
    await f.session.prompt(`P1-USER ${'first context '.repeat(12_000)}`);
    await f.session.waitForIdle();
    await f.session.reload();
    await f.session.prompt(`P2-USER ${'second context '.repeat(12_000)}`);
    await f.session.waitForIdle();
    expect(stopCount).toBe(2);

    await f.session.reload();
    await f.session.prompt(`P3-USER ${'third context '.repeat(50_000)}`);
    await f.session.waitForIdle();
    const beforeCompact = f.requests.length;
    await f.session.compact();
    const summaries = f.requests.slice(beforeCompact).map(request => JSON.stringify(request.body))
      .filter(body => body.includes('context summarization assistant'));
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    const summary = summaries.join('\n');
    expect(occurrences(summary, 'P1-PARTIAL')).toBe(1);
    expect(occurrences(summary, 'P2-PARTIAL')).toBe(1);
    expect(summary.indexOf('P1-USER')).toBeLessThan(summary.indexOf('P1-PARTIAL'));
    expect(summary.indexOf('P1-PARTIAL')).toBeLessThan(summary.indexOf('P2-USER'));
    expect(summary.indexOf('P2-USER')).toBeLessThan(summary.indexOf('P2-PARTIAL'));
  }, async (model, _index, requestBody) => {
    const body = JSON.stringify(requestBody);
    if (body.includes('context summarization assistant')) return completion(model, 'SUMMARY', 'stop');
    if (body.includes('P3-USER')) return completion(model, 'P3-DONE', 'stop');
    if (body.includes('P2-USER')) return completion(model, 'P2-PARTIAL', 'length');
    if (body.includes('P1-USER')) return completion(model, 'P1-PARTIAL', 'length');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true, contextWindow: 60_000 });
});

test('summarizes earlier marked recovery while omitting the retry attempt', async () => {
  let compactions = 0;
  let p2Responses = 0;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && compactions++ === 0) void f.session.abort();
    });
    await f.session.prompt(`P1-USER ${'first context '.repeat(12_000)}`);
    await f.session.waitForIdle();
    await f.session.reload();
    const beforeSecond = f.requests.length;
    await f.session.prompt(`P2-USER ${'second context '.repeat(12_000)}`);
    await f.session.waitForIdle();
    const secondBodies = f.requests.slice(beforeSecond).map(request => JSON.stringify(request.body));
    const summaries = secondBodies.filter(body => body.includes('context summarization assistant'));
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    expect(summaries.some(body => occurrences(body, 'P1-PARTIAL') === 1 && occurrences(body, 'P2-PARTIAL') === 0)).toBe(true);
    const retry = secondBodies.findLast(body => body.includes('P2-USER') && !body.includes('context summarization assistant'));
    expect(retry).toBeDefined();
    expect(occurrences(retry!, 'P2-PARTIAL')).toBe(0);
  }, async (model, _index, requestBody) => {
    const body = JSON.stringify(requestBody);
    if (body.includes('context summarization assistant')) return completion(model, 'SUMMARY', 'stop');
    if (body.includes('P2-USER')) {
      p2Responses++;
      return completion(model, p2Responses === 1 ? 'P2-PARTIAL' : 'RETRY-PARTIAL', 'length');
    }
    if (body.includes('P1-USER')) return completion(model, 'P1-PARTIAL', 'length');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true, contextWindow: 60_000 });
});

function observeCompactions(session: AgentSession): string[] {
  const outcomes: string[] = [];
  session.subscribe(event => {
    if (event.type !== 'compaction_end') return;
    if (event.aborted) outcomes.push('aborted');
    else if (!event.result) outcomes.push('failed');
    else outcomes.push(event.willRetry ? `${event.reason} retry` : event.reason);
  });
  return outcomes;
}

test('summarizes unmarked truncation when a queued request overflows and retries', async () => {
  let session: AgentSession;
  let summaries = 0;
  let overflowed = false;
  await fixture(async f => {
    session = f.session;
    const compactions = observeCompactions(session);
    await session.prompt(`FIRST-ASK ${'abc '.repeat(25_000)}`);
    await session.waitForIdle();
    const beforeNext = f.requests.length;
    await session.reload();
    await session.prompt('AFTER-RETRY');
    await session.waitForIdle();

    const bodies = f.requests.map(request => JSON.stringify(request.body));
    expect(compactions).toEqual(['failed', 'overflow retry']);
    expectRecoveryPosition(bodies[2]!, 'FIRST-ASK', 'PARTIAL-ONE', 'QUEUED-ASK');
    const successfulSummaries = bodies.slice(3, beforeNext - 1);
    for (const body of successfulSummaries) expect(body).toContain('context summarization assistant');
    expect(occurrences(successfulSummaries.join('\n'), 'PARTIAL-ONE')).toBe(1);
    expect(bodies).toHaveLength(beforeNext + 1);
    for (const body of bodies.slice(beforeNext - 1)) {
      expect(occurrences(body, 'FIRST-SUMMARY')).toBe(1);
      expect(body).not.toContain('PARTIAL-ONE');
    }
    expect(bodies.at(-1)).toContain('RETRY-DONE');
  }, async (model, index, body) => {
    if (index === 1) return completion(model, 'PARTIAL-ONE', 'length');
    const serialized = JSON.stringify(body);
    if (serialized.includes('context summarization assistant')) {
      if (++summaries === 1) {
        await session.steer(`QUEUED-ASK ${'xyz '.repeat(25_000)}`);
        return compactionFailure();
      }
      return completion(model, serialized.includes('FIRST-ASK') ? 'FIRST-SUMMARY' : 'TURN-SUMMARY', 'stop');
    }
    if (!overflowed) {
      overflowed = true;
      return Response.json({ error: { message: 'maximum context length is 50000 tokens' } }, { status: 400 });
    }
    return completion(model, 'RETRY-DONE', 'stop');
  }, undefined, { persistent: true, maxRetries: 0 });
});

test('retains unmarked truncation through threshold compaction before a queued request', async () => {
  let session: AgentSession;
  let summaries = 0;
  await fixture(async f => {
    session = f.session;
    const compactions = observeCompactions(session);
    await session.prompt(`HISTORY-ASK ${'old '.repeat(30_000)}`);
    await session.waitForIdle();
    await session.prompt(`FIRST-ASK ${'abc '.repeat(25_000)}`);
    await session.waitForIdle();
    await session.reload();
    await session.prompt('AFTER-THRESHOLD');
    await session.waitForIdle();

    const bodies = f.requests.map(request => JSON.stringify(request.body));
    expect(compactions).toEqual(['failed', 'threshold']);
    expect(bodies).toHaveLength(7);
    expectRecoveryPosition(bodies[3]!, 'FIRST-ASK', 'PARTIAL-ONE', 'QUEUED-ASK');
    expect(bodies[4]).toContain('HISTORY-ASK');
    expect(bodies[4]).not.toContain('PARTIAL-ONE');
    for (const body of bodies.slice(5)) {
      expect(body).toContain('HISTORY-SUMMARY');
      expect(body).toContain('SECOND-QUEUED');
      expectRecoveryPosition(body, 'FIRST-ASK', 'PARTIAL-ONE', 'QUEUED-ASK');
    }
  }, async (model, index, body) => {
    if (index === 1) return completion(model, 'HISTORY-DONE', 'stop');
    if (index === 2) return completion(model, 'PARTIAL-ONE', 'length');
    if (JSON.stringify(body).includes('context summarization assistant')) {
      if (++summaries === 1) {
        await session.steer('QUEUED-ASK');
        return compactionFailure();
      }
      await session.steer('SECOND-QUEUED');
      return completion(model, 'HISTORY-SUMMARY', 'stop');
    }
    // Report enough input usage to trigger threshold compaction before settle.
    if (index === 4) return completion(model, 'QUEUED-DONE', 'stop', 1, 55_000);
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true, contextWindow: 65_000, maxRetries: 0 });
});

test('inserts two omitted replies in order in the same summary before another turn settles', async () => {
  let stopped = 0;
  await fixture(async f => {
    f.session.subscribe(event => {
      if (event.type === 'compaction_start' && stopped < 2) {
        stopped++;
        void f.session.abort();
      }
    });
    for (const user of ['FIRST-USER', 'SECOND-USER']) {
      await f.session.prompt(`${user} ${'abc '.repeat(25_000)}`);
      await f.session.waitForIdle();
    }
    expect(stopped).toBe(2);
    // Fill the retained range without settling a third turn, which would
    // already have restored both replies via context edits.
    f.session.sessionManager.appendMessage({ role: 'user', content: 'THIRD-USER', timestamp: Date.now() });
    f.session.sessionManager.appendMessage({ role: 'user', content: 'xyz '.repeat(25_000), timestamp: Date.now() });
    const before = f.requests.length;
    await f.session.compact();
    const summaries = f.requests.slice(before).map(request => JSON.stringify(request.body));
    expect(summaries).toHaveLength(1);
    const summary = summaries[0]!;
    expectRecoveryPosition(summary, 'FIRST-USER', 'FIRST-PARTIAL', 'SECOND-USER');
    expectRecoveryPosition(summary, 'SECOND-USER', 'SECOND-PARTIAL', 'THIRD-USER');
  }, async (model, _index, body) => {
    const serialized = JSON.stringify(body);
    if (serialized.includes('context summarization assistant')) return completion(model, 'SUMMARY', 'stop');
    return completion(model, serialized.includes('SECOND-USER') ? 'SECOND-PARTIAL' : 'FIRST-PARTIAL', 'length');
  });
});

test('respects a rewrite of the recovered reply during a tool continuation', async () => {
  let session: AgentSession;
  const rewrite = defineTool({
    name: 'rewrite',
    label: 'rewrite',
    description: 'Replace the first reply',
    parameters: Type.Object({}),
    execute: async () => {
      const target = session.sessionManager.getBranch().find(entry =>
        entry.type === 'message' && entry.message.role === 'assistant',
      );
      if (!target) throw new Error('Expected a reply to rewrite');
      session.sessionManager.appendContextEdit(target.id, { content: 'REWRITTEN-REPLY' });
      return { content: [{ type: 'text', text: 'EDIT-DONE' }], details: {} };
    },
  });
  await fixture(async f => {
    session = f.session;
    session.subscribe(event => {
      if (event.type === 'compaction_start') void session.abort();
    });
    await session.prompt('Earlier context '.repeat(12_000));
    await session.waitForIdle();
    const before = f.requests.length;
    await session.prompt('CONTINUE-AND-EDIT');
    await session.waitForIdle();
    await session.prompt('AFTER-EDIT');
    await session.waitForIdle();

    const bodies = f.requests.slice(before).map(request => JSON.stringify(request.body));
    expect(bodies).toHaveLength(3);
    expect(occurrences(bodies[0]!, 'ORIGINAL-REPLY')).toBe(1);
    expect(bodies[1]).toContain('EDIT-DONE');
    for (const body of bodies.slice(1)) {
      expect(occurrences(body, 'REWRITTEN-REPLY')).toBe(1);
      expect(occurrences(body, 'ORIGINAL-REPLY')).toBe(0);
    }
  }, async (model, index, body) => {
    if (index === 1) return responsesLength(model, { text: 'ORIGINAL-REPLY' });
    const serialized = JSON.stringify(body);
    if (serialized.includes('CONTINUE-AND-EDIT') && !serialized.includes('EDIT-DONE')) {
      return responsesLength(model, { call: { id: 'call-edit', name: 'rewrite' } }, 'completed');
    }
    return responsesLength(model, { text: 'DONE' }, 'completed');
  }, undefined, { api: 'openai-responses', tools: [rewrite] });
});

function separateCompactionTimestamps(pi: ExtensionAPI) {
  // Pi ignores replies timestamped at or before the compaction millisecond.
  pi.on('session_compact', async () => { await Bun.sleep(2); });
}

test('keeps retained truncation when the next threshold compaction is stopped', async () => {
  let session: AgentSession;
  let summaries = 0;
  await fixture(async f => {
    session = f.session;
    const compactions = observeCompactions(session);
    session.subscribe(event => {
      if (event.type === 'compaction_start' && compactions.length === 2) void session.abort();
    });
    await session.prompt(`HISTORY-ASK ${'old '.repeat(30_000)}`);
    await session.waitForIdle();
    await session.prompt(`FIRST-ASK ${'abc '.repeat(25_000)}`);
    await session.waitForIdle();
    expect(compactions).toEqual(['failed', 'threshold', 'aborted']);
    const beforeStop = JSON.stringify(f.requests.at(-1)!.body);
    expect(beforeStop).toContain('HISTORY-SUMMARY');
    expectRecoveryPosition(beforeStop, 'FIRST-ASK', 'PARTIAL-ONE', 'QUEUED-ASK');

    const reopened = await f.reopenSession();
    reopened.setAutoCompactionEnabled(false);
    await reopened.prompt('AFTER-STOP');
    await reopened.waitForIdle();
    const afterStop = JSON.stringify(f.requests.at(-1)!.body);
    expect(afterStop).toContain('AFTER-STOP');
    expectRecoveryPosition(afterStop, 'FIRST-ASK', 'PARTIAL-ONE', 'QUEUED-ASK');
  }, async (model, index, body) => {
    if (index === 1) return completion(model, 'HISTORY-DONE', 'stop');
    if (index === 2) return completion(model, 'PARTIAL-ONE', 'length');
    if (JSON.stringify(body).includes('context summarization assistant')) {
      if (++summaries === 1) {
        await session.steer('QUEUED-ASK');
        return compactionFailure();
      }
      await session.steer(`SECOND-QUEUED ${'xyz '.repeat(25_000)}`);
      return completion(model, 'HISTORY-SUMMARY', 'stop');
    }
    return completion(model, 'QUEUED-DONE', 'stop', 1, 55_000);
  }, separateCompactionTimestamps, { persistent: true, contextWindow: 65_000, maxRetries: 0 });
});

test('summarizes the marked reply when Pi retries an older assistant message after reopening', async () => {
  await fixture(async f => {
    const compactions = observeCompactions(f.session);
    await f.session.prompt(`FIRST-USER ${'abc '.repeat(25_000)}`);
    await f.session.waitForIdle();
    f.session.subscribe(event => {
      if (event.type === 'compaction_start') void f.session.abort();
    });
    await f.session.prompt(`SECOND-USER ${'def '.repeat(25_000)}`);
    await f.session.waitForIdle();
    expect(compactions.at(-1)).toBe('aborted');

    // Simulate exit after two user messages were persisted but before the reply.
    for (const content of ['THIRD-USER', 'xyz '.repeat(25_000)]) {
      f.session.sessionManager.appendMessage({ role: 'user', content, timestamp: Date.now() });
    }
    const reopened = await f.reopenSession();
    const retries = observeCompactions(reopened);
    const before = f.requests.length;
    await reopened.prompt('AFTER-REOPEN');
    await reopened.waitForIdle();
    expect(retries).toEqual(['overflow retry']);
    const bodies = f.requests.slice(before).map(request => JSON.stringify(request.body));
    const summaries = bodies.filter(body => body.includes('context summarization assistant'));
    expect(occurrences(summaries.join('\n'), 'SECOND-PARTIAL')).toBe(1);
    expectRecoveryPosition(summaries.join('\n'), 'FIRST-USER', 'FIRST-PARTIAL', 'SECOND-USER');
    expect(bodies.at(-1)).toContain('REOPEN-SUMMARY');
    expect(bodies.at(-1)).not.toContain('FIRST-PARTIAL');
    expect(bodies.at(-1)).not.toContain('SECOND-PARTIAL');
  }, async (model, index, body) => {
    if (index === 1) return completion(model, 'FIRST-PARTIAL', 'length');
    if (index === 2) return compactionFailure();
    if (index === 3) return completion(model, 'SECOND-PARTIAL', 'length');
    if (JSON.stringify(body).includes('context summarization assistant')) return completion(model, 'REOPEN-SUMMARY', 'stop');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true, maxRetries: 0 });
});

test('keeps truncated text after stopping a queued request outside compaction', async () => {
  let session: AgentSession;
  await fixture(async f => {
    session = f.session;
    const compactions = observeCompactions(session);
    await session.prompt(`FIRST-ASK ${'abc '.repeat(25_000)}`);
    await session.waitForIdle();
    expect(compactions).toEqual(['failed']);
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'aborted' });

    await session.prompt('AFTER-STOP');
    await session.waitForIdle();
    const reopened = await f.reopenSession();
    await reopened.prompt('AFTER-REOPEN');
    await reopened.waitForIdle();

    const bodies = f.requests.slice(2).map(request => JSON.stringify(request.body));
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toContain('AFTER-STOP');
    expect(bodies[2]).toContain('AFTER-REOPEN');
    for (const body of bodies) expectRecoveryPosition(body, 'FIRST-ASK', 'PARTIAL-ONE', 'QUEUED-ASK');
  }, async (model, index, body) => {
    if (index === 1) return completion(model, 'PARTIAL-ONE', 'length');
    if (JSON.stringify(body).includes('context summarization assistant')) {
      await session.steer('QUEUED-ASK');
      return compactionFailure();
    }
    if (index === 3) void session.abort();
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true, maxRetries: 0 });
});

test('keeps an already restored length reply when reopening triggers another compaction', async () => {
  await fixture(async f => {
    const compactions = observeCompactions(f.session);
    await f.session.prompt(`FIRST-ASK ${'abc '.repeat(25_000)}`);
    await f.session.waitForIdle();
    expect(compactions).toEqual(['failed']);
    expect(f.session.getLastAssistantText()).toBe('PARTIAL-ONE');

    const reopened = await f.reopenSession();
    const retries = observeCompactions(reopened);
    await reopened.prompt('AFTER-REOPEN');
    await reopened.waitForIdle();
    expect(retries).toEqual(['overflow retry']);
    const next = await f.reopenSession();
    await next.prompt('NEXT-ASK');
    await next.waitForIdle();

    const bodies = f.requests.slice(2).map(request => JSON.stringify(request.body));
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toContain('context summarization assistant');
    expect(bodies[0]).not.toContain('PARTIAL-ONE');
    for (const body of bodies.slice(1)) expectRecoveryPosition(body, 'FIRST-SUMMARY', 'PARTIAL-ONE', 'AFTER-REOPEN');
    expect(bodies[2]).toContain('NEXT-ASK');
  }, (model, index, body) => {
    if (index === 1) return completion(model, 'PARTIAL-ONE', 'length');
    if (index === 2) return compactionFailure();
    if (JSON.stringify(body).includes('context summarization assistant')) return completion(model, 'FIRST-SUMMARY', 'stop');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true, maxRetries: 0 });
});

async function promptsAfterRestart(f: {
  reopenSession(): Promise<AgentSession>;
  requests: Array<{ body: unknown }>;
}) {
  const before = f.requests.length;
  const reopened = await f.reopenSession();
  for (const prompt of ['AFTER-REOPEN', 'NEXT-ASK']) {
    await reopened.prompt(prompt);
    await reopened.waitForIdle();
  }
  const next = await f.reopenSession();
  await next.prompt('REOPEN-AGAIN');
  await next.waitForIdle();
  const bodies = f.requests.slice(before).map(request => JSON.stringify(request.body));
  const summaries = bodies.filter(body => body.includes('context summarization assistant'));
  const requests = bodies.filter(body => !body.includes('context summarization assistant'));
  expect(requests).toHaveLength(3);
  expect(requests[0]).toContain('AFTER-REOPEN');
  expect(requests[1]).toContain('NEXT-ASK');
  expect(requests[2]).toContain('REOPEN-AGAIN');
  return { requests, summaries };
}

test('#633 keeps a short truncated reply across restarts without compaction', async () => {
  await fixture(async f => {
    await f.session.prompt('SHORT-ASK');
    await f.session.waitForIdle();
    expect(f.requests).toHaveLength(1);
    const { requests, summaries } = await promptsAfterRestart(f);
    expect(summaries).toHaveLength(0);
    for (const body of requests) expectRecoveryPosition(body, 'SHORT-ASK', 'SHORT-PARTIAL', 'AFTER-REOPEN');
  }, async (model, index) => index === 1
    ? completion(model, 'SHORT-PARTIAL', 'length')
    : completion(model, 'DONE', 'stop'), undefined, { persistent: true });
});

test('#633 keeps only the second truncation after a compact-and-retry and restart', async () => {
  await fixture(async f => {
    const compactions = observeCompactions(f.session);
    await f.session.prompt('Earlier context '.repeat(12_000));
    await f.session.waitForIdle();
    expect(compactions).toEqual(['overflow retry', 'failed']);
    expect(f.session.getLastAssistantText()).toBe('RETRY-PARTIAL');
    const { requests, summaries } = await promptsAfterRestart(f);
    expect(summaries.join('')).not.toContain('RETRY-PARTIAL');
    for (const body of requests) {
      expect(body).not.toContain('FIRST-ATTEMPT');
      expectRecoveryPosition(body, 'INITIAL-SUMMARY', 'RETRY-PARTIAL', 'AFTER-REOPEN');
    }
  }, async (model, index, body) => {
    if (index === 1) return completion(model, 'FIRST-ATTEMPT', 'length');
    if (JSON.stringify(body).includes('context summarization assistant')) return completion(model, 'INITIAL-SUMMARY', 'stop');
    if (index === 3) return completion(model, 'RETRY-PARTIAL', 'length');
    return completion(model, 'DONE', 'stop');
  }, separateCompactionTimestamps, { persistent: true });
});

test.each(['retained', 'summarized'])('#633 keeps only the rewritten truncated reply when %s', async range => {
  await fixture(async f => {
    await f.session.prompt('ORIGINAL-ASK');
    await f.session.waitForIdle();
    const manager = f.session.sessionManager;
    const target = manager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'assistant');
    if (!target) throw new Error('Expected a reply to rewrite');
    manager.appendContextEdit(target.id, { content: 'REWRITTEN-REPLY' });
    // Keep an intervening user message so Pi cuts after the omitted reply.
    if (range === 'summarized') {
      manager.appendMessage({ role: 'user', content: 'LATER-ASK', timestamp: Date.now() });
      manager.appendMessage({ role: 'user', content: 'Later context '.repeat(12_000), timestamp: Date.now() });
    }
    const { requests, summaries } = await promptsAfterRestart(f);
    expect(occurrences(summaries.join(''), 'REWRITTEN-REPLY')).toBe(range === 'summarized' ? 1 : 0);
    expect(summaries.join('')).not.toContain('ORIGINAL-REPLY');
    for (const body of requests) {
      expect(body).not.toContain('ORIGINAL-REPLY');
      if (range === 'summarized') {
        expect(occurrences(body, 'REWRITE-SUMMARY')).toBe(1);
        expect(body).not.toContain('REWRITTEN-REPLY');
      } else {
        expectRecoveryPosition(body, 'ORIGINAL-ASK', 'REWRITTEN-REPLY', 'AFTER-REOPEN');
      }
    }
  }, async (model, index, body) => {
    if (index === 1) return completion(model, 'ORIGINAL-REPLY', 'length');
    if (JSON.stringify(body).includes('context summarization assistant')) return completion(model, 'REWRITE-SUMMARY', 'stop');
    return completion(model, 'DONE', 'stop');
  }, undefined, { persistent: true });
});

test('resends after invalid encrypted reasoning with a pending truncated reply exactly once', async () => {
  await fixture(async f => {
    await f.session.prompt('HISTORY-ASK');
    await f.session.waitForIdle();
    const compactions = observeCompactions(f.session);
    f.session.subscribe(event => {
      if (event.type === 'compaction_start') void f.session.abort();
    });
    await f.session.prompt(`FIRST-ASK ${'abc '.repeat(25_000)}`);
    await f.session.waitForIdle();
    expect(compactions).toEqual(['aborted']);

    await f.session.prompt('CONTINUE-ASK');
    await f.session.waitForIdle();
    const bodies = f.requests.slice(2).map(request => JSON.stringify(request.body));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain('OLD-CIPHER');
    expect(bodies[1]).not.toContain('OLD-CIPHER');
    for (const body of bodies) expectRecoveryPosition(body, 'FIRST-ASK', 'PARTIAL-ONE', 'CONTINUE-ASK');
    expect(f.session.getLastAssistantText()).toBe('CONTINUED');
    expect(f.session.messages.some(message => message.role === 'assistant' && message.stopReason === 'error')).toBe(false);
  }, (model, index, body) => {
    if (index === 1) return responsesLength(model, { text: 'HISTORY-DONE', cipher: 'OLD-CIPHER' }, 'completed');
    if (index === 2) return responsesLength(model, { text: 'PARTIAL-ONE' });
    if (JSON.stringify(body).includes('OLD-CIPHER')) {
      return Response.json({ error: { code: 'invalid_encrypted_content', message: 'Invalid reasoning' } }, { status: 400 });
    }
    return responsesLength(model, { text: 'CONTINUED' }, 'completed');
  }, undefined, { api: 'openai-responses', maxRetries: 0 });
});
