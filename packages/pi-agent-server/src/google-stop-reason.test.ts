import { describe, expect, test } from 'bun:test';
import { FinishReason } from '@google/genai';
import { mapStopReason } from '@earendil-works/pi-ai/api/google-shared';

describe('locked Pi Gemini stop-reason mapping', () => {
  test.each([
    [FinishReason.STOP, 'stop'],
    [FinishReason.MAX_TOKENS, 'length'],
    [FinishReason.CONTINUATION, 'length'],
    [FinishReason.SAFETY, 'error'],
    [FinishReason.RECITATION, 'error'],
    [FinishReason.MALFORMED_FUNCTION_CALL, 'error'],
    [FinishReason.UNEXPECTED_TOOL_CALL, 'error'],
  ])('%s maps to %s', (reason, expected) => {
    expect(mapStopReason(reason)).toBe(expected);
  });
});

import { PiEventAdapter } from '../../shared/src/agent/backend/pi/event-adapter.ts';
import { formatGooglePromptBlockError } from '@earendil-works/pi-ai/api/google-shared';

test('Gemini conversion errors stay failed in PiEventAdapter without empty-output prompts', () => {
  for (const reason of [FinishReason.SAFETY, FinishReason.RECITATION, FinishReason.MALFORMED_FUNCTION_CALL]) {
    const adapter = new PiEventAdapter();
    adapter.startTurn();
    const stopReason = mapStopReason(reason);
    [...adapter.adaptEvent({ type: 'message_end', message: {
      role: 'assistant', model: 'gemini-fixture', stopReason, errorMessage: `Provider stopped with: ${reason}`, content: [],
    } } as any)];
    expect([...adapter.adaptEvent({ type: 'agent_settled' } as any)]).toEqual([
      { type: 'complete', status: 'failed', stopReason, model: 'gemini-fixture' },
    ]);
  }

  const adapter = new PiEventAdapter();
  adapter.startTurn();
  const errorMessage = formatGooglePromptBlockError('Google', { blockReason: FinishReason.SAFETY } as any);
  [...adapter.adaptEvent({ type: 'message_end', message: {
    role: 'assistant', model: 'gemini-fixture', stopReason: mapStopReason(FinishReason.SAFETY), errorMessage, content: [],
  } } as any)];
  expect([...adapter.adaptEvent({ type: 'agent_settled' } as any)]).toEqual([
    { type: 'complete', status: 'failed', stopReason: 'error', model: 'gemini-fixture' },
  ]);
});
