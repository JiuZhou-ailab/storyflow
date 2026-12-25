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
