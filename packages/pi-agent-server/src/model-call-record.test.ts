// input: Real Pi sessions and a loopback provider that retries, truncates and stalls
// output: Regression proof for the content-free record of every main-session model call
// pos: Contract test for the provider hook that feeds session turn metrics (#688)

import { expect, test } from 'bun:test';
import type { ModelCallRecord } from '../../core/src/types/index.ts';
import { fixture } from './managed-fallback.fixture.ts';

const SECRET_TEXT = 'REPLY-BODY-MUST-NOT-LEAK';

function chunk(model: string, choice: object, usage?: object): string {
  return `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, ...choice }], ...(usage ? { usage } : {}) })}\n\n`;
}

function reply(model: string, finishReason: 'stop' | 'length' = 'stop'): Response {
  return new Response(
    chunk(model, { delta: { role: 'assistant', content: SECRET_TEXT }, finish_reason: null })
    + chunk(model, { delta: {}, finish_reason: finishReason }, {
      prompt_tokens: 100, completion_tokens: 30, total_tokens: 130,
      prompt_tokens_details: { cached_tokens: 40 },
      completion_tokens_details: { reasoning_tokens: 20 },
    }) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

/** The last report for an ID replaces earlier ones, as in the Host adapter. */
function latest(reports: ModelCallRecord[]): ModelCallRecord[] {
  return [...new Map(reports.map(call => [call.modelCallId, call])).values()];
}

const correlation = (headers: Headers) => ({
  id: headers.get('x-storyflow-model-call-id'),
  attempt: headers.get('x-storyflow-attempt'),
});

test('keeps one record per call across a retry, matching the request headers', async () => {
  const reports: ModelCallRecord[] = [];
  await fixture(async f => {
    await f.session.prompt('PROMPT-MUST-NOT-LEAK');
    await f.session.waitForIdle();

    expect(f.requests).toHaveLength(2);
    const [first, second] = f.requests.map(request => correlation(request.headers));
    expect(second).toEqual({ id: first!.id, attempt: '1' });
    const calls = latest(reports);
    expect(calls).toEqual([{
      modelCallId: first!.id!,
      attempt: 1,
      model: f.requests[1]!.model,
      stopReason: 'stop',
      usage: { inputTokens: 60, outputTokens: 30, reasoningTokens: 20, cacheReadTokens: 40, cacheCreationTokens: 0 },
      firstContentMs: expect.any(Number),
      durationMs: expect.any(Number),
    }]);
    // Both timings include the failed first attempt.
    expect(calls[0]!.firstContentMs).toBeGreaterThanOrEqual(40);
    expect(calls[0]!.durationMs).toBeGreaterThanOrEqual(calls[0]!.firstContentMs!);
    // A stop during the retry wait would leave the failed attempt.
    expect(reports).toContainEqual(expect.objectContaining({ attempt: 0, stopReason: 'error', usage: undefined }));
    expect(JSON.stringify(reports)).not.toContain('MUST-NOT-LEAK');
  }, async (model, index) => {
    if (index > 1) return reply(model);
    await Bun.sleep(50);
    return new Response('overloaded', { status: 503 });
  }, undefined, { onModelCall: call => reports.push(call), disabled: true });
});

test('leaves compaction out and starts a new call after it', async () => {
  const reports: ModelCallRecord[] = [];
  await fixture(async f => {
    await f.session.setModel(f.session.modelRuntime.getModel('fixture', 'deepseek-v4-pro')!);
    await f.session.prompt('Earlier context '.repeat(24_000));
    await f.session.waitForIdle();

    const sent = f.requests.map(request => correlation(request.headers));
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(call => call.id)).size).toBe(3);
    expect(sent.map(call => call.attempt)).toEqual(['0', '0', '0']);
    expect(latest(reports).map(call => [call.modelCallId, call.attempt, call.stopReason])).toEqual([
      [sent[0]!.id!, 0, 'length'],
      [sent[2]!.id!, 0, 'length'],
    ]);
  }, (model, index) => reply(model, index === 2 ? 'stop' : 'length'), undefined, {
    candidateContext: 50_000,
    onModelCall: call => reports.push(call),
  });
});

test('records a stopped call, and its ID before it ends', async () => {
  const reports: ModelCallRecord[] = [];
  const streaming = Promise.withResolvers<void>();
  await fixture(async f => {
    const running = f.session.prompt('stop me');
    await streaming.promise;
    const id = correlation(f.requests[0]!.headers).id!;
    // What survives when the process exits during the call.
    expect(latest(reports)).toEqual([{
      modelCallId: id, attempt: 0, model: f.requests[0]!.model, firstContentMs: expect.any(Number),
    }]);
    await f.session.abort();
    await running;
    expect(latest(reports)).toEqual([{
      modelCallId: id, attempt: 0, model: f.requests[0]!.model, stopReason: 'aborted',
      firstContentMs: expect.any(Number), durationMs: expect.any(Number),
    }]);
  }, model => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        chunk(model, { delta: { role: 'assistant', content: SECRET_TEXT }, finish_reason: null })));
    },
  }), { headers: { 'content-type': 'text/event-stream' } }), undefined, {
    onModelCall: call => {
      reports.push(call);
      if (call.firstContentMs !== undefined) streaming.resolve();
    },
  });
});
