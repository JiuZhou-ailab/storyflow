// input: Real Pi AgentSession event streams and loopback model responses
// output: Overflow recovery presentation at the agent_start boundary
// pos: Integration coverage for the shared Pi event adapter

import { expect, test } from 'bun:test';
import type { AgentSession, InlineExtension } from '@earendil-works/pi-coding-agent';
import { PiEventAdapter } from '../../shared/src/agent/backend/pi/event-adapter.ts';
import { fixture } from './managed-fallback.fixture.ts';

const RECOVERY_FAILURE = 'Truncated response recovery failed after one compact-and-retry attempt.';

function waitForPiTimestampTick(): void {
  // Pi ignores a retry response whose timestamp is not later than the
  // compaction entry. The loopback model can otherwise produce both in one
  // millisecond, making this event-flow test depend on scheduler timing.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}

function completion(model: string, text: string, reason: 'stop' | 'length'): Response {
  const chunk = (delta: object, finishReason: string | null) => ({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  return new Response(
    [chunk({ role: 'assistant', content: text }, null), chunk({}, reason)]
      .map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function collectAdapterErrors(session: AgentSession) {
  const adapter = new PiEventAdapter();
  const errors: string[] = [];
  const eventRoles: string[] = [];
  const unsubscribe = session.subscribe((event: any) => {
    if (event.type === 'message_start') eventRoles.push(event.message?.role ?? 'unknown');
    if (event.type === 'compaction_end' && event.result) waitForPiTimestampTick();
    for (const projected of adapter.adaptEvent(event)) {
      if (projected.type === 'error') errors.push(projected.message);
    }
  });
  return {
    adapter,
    errors,
    eventRoles,
    unsubscribe,
  };
}

function recoveryErrors(errors: string[]): string[] {
  return errors.filter(error => error.includes(RECOVERY_FAILURE));
}

test.serial('real Pi overflow recovery failure is shown once and stale preflight failure is hidden on the next prompt', async () => {
  await fixture(async f => {
    const { adapter, errors, unsubscribe } = collectAdapterErrors(f.session);
    try {
      await f.session.setModel(f.session.modelRuntime.getModel('fixture', 'deepseek-v4-pro')!);
      adapter.startTurn();
      await f.session.prompt('Earlier context '.repeat(24_000));
      await f.session.waitForIdle();
      expect(recoveryErrors(errors)).toHaveLength(1);

      const beforeNextPrompt = errors.length;
      const requestsBeforeNextPrompt = f.requests.length;
      adapter.startTurn();
      await f.session.prompt('A new user message');
      await f.session.waitForIdle();

      expect(f.requests.length - requestsBeforeNextPrompt).toBe(1);
      expect(errors.slice(beforeNextPrompt).filter(error => error.includes(RECOVERY_FAILURE))).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  }, (model, index) => {
    if (index === 1) return completion(model, 'VISIBLE-PARTIAL', 'length');
    if (index === 2) return completion(model, 'COMPACTION-SUMMARY', 'stop');
    if (index === 3) return completion(model, 'RETRY-TRUNCATED', 'length');
    return completion(model, 'DONE', 'stop');
  }, undefined, { candidateContext: 50_000 });
});

test.serial('real Pi custom-only turn shows an overflow recovery failure once', async () => {
  let triggerCustomTurn: (() => void) | undefined;
  const extension = (pi: any) => {
    pi.on('session_start', () => {
      triggerCustomTurn = () => {
        pi.sendMessage(
          { customType: 'overflow-fixture', content: 'Earlier context '.repeat(24_000), display: true },
          { triggerTurn: true },
        );
      };
    });
  };

  await fixture(async f => {
    const { errors, unsubscribe } = collectAdapterErrors(f.session);
    try {
      expect(triggerCustomTurn).toBeDefined();
      triggerCustomTurn!();
      await f.session.waitForIdle();
      expect(recoveryErrors(errors)).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  }, (model, index) => {
    if (index === 1) return completion(model, 'VISIBLE-PARTIAL', 'length');
    if (index === 2) return completion(model, 'COMPACTION-SUMMARY', 'stop');
    if (index === 3) return completion(model, 'RETRY-TRUNCATED', 'length');
    return completion(model, 'DONE', 'stop');
  }, extension, { candidateContext: 50_000 });
});
