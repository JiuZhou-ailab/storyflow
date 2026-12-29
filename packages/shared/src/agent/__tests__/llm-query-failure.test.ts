import { describe, expect, it } from 'bun:test';
import { formatLlmQueryFailure } from '../llm-tool.ts';

describe('formatLlmQueryFailure', () => {
  it('keeps timeout reason and effective query context readable', () => {
    expect(formatLlmQueryFailure({
      text: '',
      status: 'cancelled',
      model: 'deepseek-v4-flash',
      stopReason: 'aborted',
      timeoutMs: 120_000,
      warning: 'queryLlm timed out after 120s',
    })).toBe('call_llm cancelled: queryLlm timed out after 120s (model=deepseek-v4-flash, timeout=120000ms)');
  });

  it('retains partial output for an incomplete response', () => {
    expect(formatLlmQueryFailure({
      text: 'partial answer',
      status: 'incomplete',
      stopReason: 'length',
    })).toBe('call_llm incomplete: length\nPartial output:\npartial answer');
  });
});
