// input: Mock Pi lifecycle events, tool payloads, and session state
// output: Regression coverage for ordered assistant content, tool failure, and retry ownership projection
// pos: Contract tests for the Pi-to-Craft UI event boundary

/**
 * Tests for PiEventAdapter
 *
 * Tests the Pi SDK AgentEvent / AgentSessionEvent → Craft AgentEvent conversion.
 * Each test provides mock Pi SDK event objects and verifies the AgentEvents produced.
 */
import { describe, it, test, expect, beforeEach } from 'bun:test';
import { PiEventAdapter } from '../backend/pi/event-adapter.ts';
import { stream as streamGemini } from '@earendil-works/pi-ai/api/google-generative-ai';
import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import { setupI18n } from '../../i18n/index.ts';

function geminiModel(): Model<"google-generative-ai"> {
  return {
    id: 'gemini-3.8-flash', name: 'Gemini fixture', api: 'google-generative-ai', provider: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta', reasoning: true, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000, maxTokens: 100,
  };
}

async function runGeminiResponse(chunk: Record<string, unknown>): Promise<AssistantMessage> {
  const body = `data: ${JSON.stringify(chunk)}\n\n`;
  const fakeFetch = (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
  const events = [];
  for await (const event of streamGemini(geminiModel(), { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] } as any, { apiKey: 'fixture', maxRetries: 0, fetch: fakeFetch })) {
    events.push(event);
  }
  const terminal = events.find((event) => event.type === 'error' || event.type === 'done');
  if (!terminal) throw new Error('Gemini stream produced no terminal event');
  return terminal.type === 'error' ? terminal.error : terminal.message;
}

function adaptGeminiMessage(message: AssistantMessage): any[] {
  const adapter = new PiEventAdapter();
  adapter.startTurn();
  const events = [...adapter.adaptEvent({ type: 'message_end', message } as any)];
  events.push(...adapter.adaptEvent({ type: 'agent_settled' } as any));
  return events;
}

it('settles incomplete output with a usable error and usage in a fresh headless process', () => {
  const adapterPath = import.meta.resolve('../backend/pi/event-adapter.ts');
  const script = `
    import { PiEventAdapter } from ${JSON.stringify(adapterPath)};
    const adapter = new PiEventAdapter();
    adapter.startTurn();
    [...adapter.adaptEvent({ type: 'message_end', message: {
      role: 'assistant', model: 'fixture', stopReason: 'length',
      content: [{ type: 'text', text: 'Partial' }],
      usage: { input: 13, output: 7, cacheRead: 0, cacheWrite: 0, cost: { total: 0.42 } },
    } })];
    console.log(JSON.stringify([...adapter.adaptEvent({ type: 'agent_settled' })]));
  `;
  const child = Bun.spawnSync([process.execPath, '--eval', script]);
  expect(child.exitCode).toBe(0);
  const events = JSON.parse(child.stdout.toString());
  expect(events[0]).toMatchObject({ type: 'error', message: expect.stringContaining('output limit') });
  expect(events[1]).toMatchObject({ type: 'complete', status: 'incomplete',
    usage: { inputTokens: 13, outputTokens: 7, costUsd: 0.42 } });
});

// Helper: collect all events from a generator
/** Transcript-facing events. Live activity signals are covered in pi-event-adapter-activity.test.ts. */
function collect(gen: Generator<any>): any[] {
  return [...gen].filter(event => event.type !== 'activity');
}

describe('PiEventAdapter', () => {
  let adapter: PiEventAdapter;

  beforeEach(() => {
    adapter = new PiEventAdapter();
    adapter.startTurn();
  });

  // ============================================================
  // Agent lifecycle
  // ============================================================

  describe('agent lifecycle', () => {
    it('should emit nothing for agent_start', () => {
      const events = collect(adapter.adaptEvent({ type: 'agent_start' } as any));
      expect(events).toHaveLength(0);
    });

    it('should wait for agent_settled before emitting complete', () => {
      const events = collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(events).toHaveLength(0);
      const settledEvents = collect(adapter.adaptEvent({ type: 'agent_settled' } as any));
      expect(settledEvents).toHaveLength(1);
      expect(settledEvents[0]).toMatchObject({ type: 'complete' });
    });

    it('should aggregate usage across every model call in the user turn', () => {
      const firstCallEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        contextWindow: 131_072,
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Checking',
          usage: {
            input: 100,
            output: 40,
            cacheRead: 20,
            cacheWrite: 10,
            totalTokens: 170,
            cost: { total: 0.01 },
          },
        },
      } as any));
      expect(firstCallEvents).toContainEqual({
        type: 'usage_update',
        usage: {
          contextTokens: 130,
          contextWindow: 131_072,
        },
      });
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Done',
          usage: {
            input: 200,
            output: 50,
            cacheRead: 30,
            cacheWrite: 5,
            totalTokens: 285,
            cost: { total: 0.02 },
          },
        },
      } as any));

      expect(adapter.getTurnUsageSnapshot()).toEqual({
        inputTokens: 365,
        outputTokens: 90,
        modelCalls: 2,
        cacheReadTokens: 50,
        cacheCreationTokens: 15,
        costUsd: 0.03,
        contextTokens: 235,
        contextWindow: 131_072,
      });

      const events = collect(adapter.adaptEvent({ type: 'agent_settled' } as any));

      expect(events).toMatchObject([{
        type: 'complete',
        usage: {
          inputTokens: 365,
          outputTokens: 90,
          modelCalls: 2,
          cacheReadTokens: 50,
          cacheCreationTokens: 15,
          costUsd: 0.03,
          contextTokens: 235,
          contextWindow: 131_072,
        },
      }]);
    });

    it('should include subagent usage without replacing parent context usage', () => {
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Delegating',
          usage: {
            input: 100,
            output: 40,
            cacheRead: 20,
            cacheWrite: 10,
            totalTokens: 170,
            cost: { total: 0.01 },
          },
        },
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'subagent-1',
        toolName: 'subagent',
        args: { tasks: [{ task: 'inspect', capability: 'read_only' }] },
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'subagent-1',
        result: {
          content: [{ type: 'text', text: 'done' }],
          details: {
            kind: 'storyflow-subagent',
            results: [],
            usage: {
              input: 120,
              output: 30,
              cacheRead: 10,
              cacheWrite: 5,
              cost: 0.02,
              modelCalls: 3,
            },
          },
        },
        isError: false,
      } as any));
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Done',
          usage: {
            input: 200,
            output: 50,
            cacheRead: 30,
            cacheWrite: 5,
            totalTokens: 285,
            cost: { total: 0.03 },
          },
        },
      } as any));

      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([{
        type: 'complete',
        usage: {
          inputTokens: 500,
          outputTokens: 120,
          modelCalls: 5,
          cacheReadTokens: 60,
          cacheCreationTokens: 20,
          costUsd: 0.06,
          contextTokens: 235,
          contextWindow: undefined,
        },
      }]);
    });

    it('should reset turn usage before the next user turn', () => {
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Done',
          usage: {
            input: 100,
            output: 25,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 125,
            cost: { total: 0.01 },
          },
        },
      } as any));
      collect(adapter.adaptEvent({ type: 'agent_settled' } as any));

      adapter.startTurn();

      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
        { type: 'complete' },
      ]);
    });
  });

  // ============================================================
  // Turn lifecycle
  // ============================================================

  describe('turn lifecycle', () => {
    it('should set currentTurnId on turn_start', () => {
      // turn_start is handled internally — emits no events
      const events = collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      expect(events).toHaveLength(0);
    });

    it('should emit nothing on turn_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({ type: 'turn_end' } as any));
      expect(events).toHaveLength(0);
    });

    it('should generate sequential turn IDs across turns', () => {
      // First turn (turnIndex=1 from beforeEach startTurn)
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Hello' },
      } as any));
      expect(events1[0].turnId).toMatch(/^pi-turn-1/);

      // End first turn, start second
      collect(adapter.adaptEvent({ type: 'turn_end' } as any));
      adapter.startTurn();
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'World' },
      } as any));
      expect(events2[0].turnId).toMatch(/^pi-turn-2/);
    });
  });

  // ============================================================
  // Message events — text streaming
  // ============================================================

  describe('message events', () => {
    it('should emit nothing for message_start', () => {
      const events = collect(adapter.adaptEvent({ type: 'message_start' } as any));
      expect(events).toHaveLength(0);
    });

    it('should emit text_delta for message_update with text_delta', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Hello' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_delta',
        text: 'Hello',
      });
      expect(events[0].turnId).toMatch(/^pi-turn-1__m0$/);
    });

    it('should skip message_update without text_delta type', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'usage_delta', delta: null },
      } as any));
      expect(events).toHaveLength(0);
    });

    it('should skip message_update with empty delta', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: '' },
      } as any));
      expect(events).toHaveLength(0);
    });

    it('should reuse same sub-turnId for consecutive deltas', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events1 = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Hello' },
      } as any));
      const events2 = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: ' World' },
      } as any));

      expect(events1[0].turnId).toBe(events2[0].turnId);
    });

    it('should preserve thinking and answer as ordered streaming blocks', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events = [
        ...collect(adapter.adaptEvent({
          type: 'message_update',
          assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 },
        } as any)),
        ...collect(adapter.adaptEvent({
          type: 'message_update',
          assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Checking the evidence' },
        } as any)),
        ...collect(adapter.adaptEvent({
          type: 'message_update',
          assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'Checking the evidence' },
        } as any)),
        ...collect(adapter.adaptEvent({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Final answer' },
        } as any)),
        ...collect(adapter.adaptEvent({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'Checking the evidence' }, { type: 'text', text: 'Final answer' }] },
        } as any)),
      ];

      expect(events).toEqual([
        { type: 'text_delta', text: 'Checking the evidence', turnId: 'pi-turn-1__m0', isIntermediate: true },
        { type: 'text_complete', text: 'Checking the evidence', isIntermediate: true, turnId: 'pi-turn-1__m0' },
        { type: 'text_delta', text: 'Final answer', turnId: 'pi-turn-1__m1' },
        { type: 'text_complete', text: 'Final answer', isIntermediate: false, turnId: 'pi-turn-1__m1', sdkTurnAnchor: undefined },
      ]);
    });

    it('should emit text_complete for final assistant message_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Hello there' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Hello there',
        isIntermediate: false,
      });
    });

    it('should forward sdkTurnAnchor from message_end into text_complete', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        sdkTurnAnchor: 'entry_abc123',
        message: { role: 'assistant', stopReason: 'stop', content: 'Anchored output' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Anchored output',
        sdkTurnAnchor: 'entry_abc123',
      });
    });

    it('should skip non-assistant message_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'user', content: 'Hello' },
      } as any));
      expect(events).toHaveLength(0);
    });

    it('should skip toolResult message_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'toolResult', content: 'result' },
      } as any));
      expect(events).toHaveLength(0);
    });

    it('should extract text from content array', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [
            { type: 'text', text: 'Part 1' },
            { type: 'text', text: ' Part 2' },
          ],
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].text).toBe('Part 1 Part 2');
    });

    it('should skip message_end with no text content', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'tool_use', id: 'tool1' }],
        },
      } as any));
      expect(events).toHaveLength(0);
    });
  });

  // ============================================================
  // Intermediate vs final text classification
  // ============================================================

  describe('intermediate text classification', () => {
    it('should set isIntermediate: true when stopReason is toolUse', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Let me check that...',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Let me check that...',
        isIntermediate: true,
      });
    });

    it('should set isIntermediate: false when stopReason is stop', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Here is the final answer.',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Here is the final answer.',
        isIntermediate: false,
      });
    });

    it('should allow multiple intermediate messages in a turn', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // First intermediate message
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Let me read the file...',
        },
      } as any));

      // Simulate tool execution between intermediates
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'tool1',
        toolName: 'read',
        args: { path: '/foo.ts' },
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'tool1',
        result: 'file content',
        isError: false,
      } as any));

      // Second intermediate message
      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Now let me check the tests...',
        },
      } as any));

      expect(events1).toHaveLength(1);
      expect(events1[0].isIntermediate).toBe(true);

      expect(events2).toHaveLength(1);
      expect(events2[0].isIntermediate).toBe(true);
    });

    it('should block duplicate final messages in same turn', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // First final message
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Final answer',
        },
      } as any));

      // Duplicate final message (should be blocked)
      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Duplicate final',
        },
      } as any));

      expect(events1).toHaveLength(1);
      expect(events2).toHaveLength(0);
    });

    it('should allow final message after tool completion resets state', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Intermediate message
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'toolUse', content: 'Checking...' },
      } as any));

      // Tool execution
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'tool1',
        toolName: 'read',
        args: {},
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'tool1',
        result: 'output',
        isError: false,
      } as any));

      // Final message after tool — should work because tool_execution_end resets hasEmittedFinalText
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Here is the answer.' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].isIntermediate).toBe(false);
    });
  });

  // ============================================================
  // Sub-turnId isolation
  // ============================================================

  describe('sub-turnId isolation', () => {
    it('should generate unique sub-turnIds for text blocks', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // First text block
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'toolUse', content: 'First' },
      } as any));

      // Tool between text blocks
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'read',
        args: {},
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 't1',
        result: 'ok',
        isError: false,
      } as any));

      // Second text block
      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Second' },
      } as any));

      expect(events1[0].turnId).not.toBe(events2[0].turnId);
      expect(events1[0].turnId).toMatch(/^pi-turn-1__m/);
      expect(events2[0].turnId).toMatch(/^pi-turn-1__m/);
    });

    it('should use streaming sub-turnId when deltas preceded text_complete', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Stream deltas first
      const deltaEvents = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Hello' },
      } as any));

      // Then text_complete
      const completeEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Hello world' },
      } as any));

      // text_complete should reuse the delta's sub-turnId
      expect(completeEvents[0].turnId).toBe(deltaEvents[0].turnId);
    });

    it('should reset sub-turnId counter across turns', () => {
      // First turn
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Turn 1' },
      } as any));

      // End turn, start new one
      collect(adapter.adaptEvent({ type: 'turn_end' } as any));
      adapter.startTurn();
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Turn 2' },
      } as any));

      // Sub-turn counter resets: both should end with m0
      expect(events1[0].turnId).toBe('pi-turn-1__m0');
      expect(events2[0].turnId).toBe('pi-turn-2__m0');
    });
  });

  // ============================================================
  // Error surfacing
  // ============================================================

  describe('error surfacing', () => {
    it('should emit plain error for unclassified error messages', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Something went wrong internally',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'error',
        message: 'Something went wrong internally',
      });
    });

    it('should emit typed_error for raw upstream HTML pages', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '<html><head><title>400 Bad Request</title></head><body><center><h1>400 Bad Request</h1></center><hr><center>cloudflare</center></body></html>',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect((events[0] as any).error.code).toBe('service_error');
      expect((events[0] as any).error.message.toLowerCase()).not.toContain('<html');
    });

    it('should emit typed_error for auth-expiry error messages', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Provided authentication token is expired. Please try signing in again.',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('expired_oauth_token');
    });

    it('should emit typed_error for 401 unauthorized errors', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '401 Unauthorized',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('invalid_api_key');
    });

    it('should emit typed_error for billing/402 errors', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '402 Payment required',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('billing_error');
    });

    it('should emit typed_error for rate limit errors', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '429 Too many requests - rate limit exceeded',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('rate_limited');
    });

    it('should emit typed_error for provider content filtering', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Provider finish_reason: content_filtered',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('content_filtered');
      expect(events[0].error.message).not.toContain('finish_reason');
    });

    it('should turn the real Gemini request_body_invalid JSON into one typed error', async () => {
      const i18n = setupI18n();
      const previousLanguage = i18n.language;
      await i18n.changeLanguage('zh-Hans');
      try {
      const raw = JSON.stringify({
        error: {
          message: 'Request contains an invalid argument.',
          type: 'invalid_request_error',
          code: 'request_body_invalid',
          upstream_status: 400,
          scope: 'upstream_request',
          retryable: false,
        },
      });
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: raw,
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'typed_error',
        error: {
          code: 'invalid_request',
          title: '模型请求被拒绝',
          message: '模型服务拒绝了这次请求。请重试，或切换模型后继续。',
          details: [raw],
          originalError: raw,
        },
      });
      } finally {
        await i18n.changeLanguage(previousLanguage);
      }
    });

    it('should not emit error without errorMessage even if stopReason is error', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          // No errorMessage — fall through to normal text extraction
          content: 'Some partial content',
        },
      } as any));

      // Should emit as text_complete, not error
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('text_complete');
    });
  });

  // ============================================================
  // Tool events
  // ============================================================

  describe('tool events', () => {
    it('should emit tool_start for tool_execution_start', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_123',
        toolName: 'bash',
        args: { command: 'ls -la', description: 'List files' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Bash',
        toolUseId: 'call_123',
        input: { command: 'ls -la', description: 'List files' },
        displayName: 'Run Command',
      });
    });

    it('should strip deprecated model-visible UI metadata', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_no_store',
        toolName: 'bash',
        args: {
          command: 'npm test',
          _intent: 'Run unit tests',
          _displayName: 'Run Tests',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Bash',
        toolUseId: 'call_no_store',
        input: { command: 'npm test' },
        displayName: 'Run Command',
      });
      expect(events[0].intent).toBeUndefined();
      expect(events[0].input).not.toHaveProperty('_intent');
      expect(events[0].input).not.toHaveProperty('_displayName');
    });

    it('should preserve edits[] for Pi edit tools while deriving legacy diff fields', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_edit',
        toolName: 'edit',
        args: {
          path: '/src/app.ts',
          edits: [
            { oldText: 'const a = 1', newText: 'const a = 2' },
            { oldText: 'const b = 1', newText: 'const b = 2' },
          ],
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Edit',
        toolUseId: 'call_edit',
        input: {
          file_path: '/src/app.ts',
          old_string: 'const a = 1',
          new_string: 'const a = 2',
          edits: [
            { oldText: 'const a = 1', newText: 'const a = 2' },
            { oldText: 'const b = 1', newText: 'const b = 2' },
          ],
        },
      });
    });

    it('should resolve Pi lowercase tool names to PascalCase', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const toolTests = [
        { piName: 'read', expected: 'Read' },
        { piName: 'write', expected: 'Write' },
        { piName: 'edit', expected: 'Edit' },
        { piName: 'grep', expected: 'Grep' },
        { piName: 'find', expected: 'Find' },
        { piName: 'ls', expected: 'Ls' },
        { piName: 'task', expected: 'task' },
      ];

      for (const { piName, expected } of toolTests) {
        const events = collect(adapter.adaptEvent({
          type: 'tool_execution_start',
          toolCallId: `call_${piName}`,
          toolName: piName,
          args: {},
        } as any));

        expect(events[0].toolName).toBe(expected);
      }
    });

    it('should emit tool_result for tool_execution_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Start tool first
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'read',
        args: { path: '/foo.ts' },
      } as any));

      // End tool
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: { content: [{ type: 'text', text: 'file contents' }] },
        isError: false,
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_result',
        toolUseId: 'call_1',
        toolName: 'Read',
        result: 'file contents',
        isError: false,
      });
    });

    it('passes the Pi execution time through for completed, failed and file-read tools', () => {
      const run = (toolCallId: string, command: string, end: object) => {
        collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId, toolName: 'bash', args: { command } } as any));
        return collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId, result: 'x', ...end } as any))[0];
      };
      expect(run('ok', 'make', { isError: false, durationMs: 1500 })).toMatchObject({ toolName: 'Bash', durationMs: 1500 });
      expect(run('bad', 'make', { isError: true, durationMs: 0 })).toMatchObject({ isError: true, durationMs: 0 });
      expect(run('read', 'cat /tmp/a.txt', { isError: false, durationMs: 12 })).toMatchObject({ toolName: 'Read', durationMs: 12 });
      expect(run('none', 'make', { isError: false })).not.toHaveProperty('durationMs');
    });

    it('should handle string result in tool_execution_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: {},
      } as any));

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: 'command output',
        isError: false,
      } as any));

      expect(events[0].result).toBe('command output');
    });

    it('should handle error tool results', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: {},
      } as any));

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: null,
        isError: true,
      } as any));

      expect(events[0]).toMatchObject({
        type: 'tool_result',
        isError: true,
        result: 'Tool execution failed',
      });
    });

    it('should preserve errors reported in tool result details', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'web_search',
        args: { query: 'Storyflow' },
      } as any));

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: {
          content: [{ type: 'text', text: 'Search failed' }],
          details: { isError: true },
        },
        isError: false,
      } as any));

      expect(events[0]).toMatchObject({
        type: 'tool_result',
        toolName: 'WebSearch',
        result: 'Search failed',
        isError: true,
      });
    });

    function startWithUpdates(toolName: string, updates: string[]) {
      const call = { toolCallId: 'call_1', toolName, args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call }));
      for (const text of updates) {
        collect(adapter.adaptEvent({
          type: 'tool_execution_update', ...call,
          partialResult: { content: [{ type: 'text', text }] },
        }));
      }
      return (text: string, isError = false) => collect(adapter.adaptEvent({
        type: 'tool_execution_end', ...call, isError,
        result: { content: text ? [{ type: 'text', text }] : [] },
      }))[0];
    }

    it('shows Pi Bash snapshots A, AB, ABC only once', () => {
      const finish = startWithUpdates('bash', ['A', 'AB', 'ABC']);
      expect(finish('ABC').result).toBe('ABC');
    });

    it('prefers the final Bash result when the preview is incomplete', () => {
      const finish = startWithUpdates('bash', ['A', 'AB']);
      expect(finish('ABC').result).toBe('ABC');
    });

    it('uses only the latest Bash snapshot when final text is missing', () => {
      const finish = startWithUpdates('bash', ['A', 'AB', 'ABC']);
      expect(finish('').result).toBe('ABC');
    });

    it('uses the latest extension-tool snapshot when final text is missing', () => {
      const finish = startWithUpdates('extension_tool', ['A', 'AB', 'ABC']);
      expect(finish('').result).toBe('ABC');
    });

    it('uses only the latest extension-tool progress when final text is missing', () => {
      const finish = startWithUpdates('extension_tool', ['A', 'B', 'C']);
      expect(finish('').result).toBe('C');
    });

    it('uses tool as the fallback name when Pi sends an empty tool name', () => {
      const start = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'empty-name',
        toolName: '',
        args: {},
      } as any));
      expect(start[0]).toMatchObject({ type: 'tool_start', toolName: 'tool' });

      const end = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'empty-name',
        toolName: '',
        result: { content: [{ type: 'text', text: 'done' }] },
        isError: false,
      } as any));
      expect(end[0]).toMatchObject({ type: 'tool_result', toolName: 'tool', result: 'done' });
    });

    it('keeps the final Bash tail, truncation notice and exit status', () => {
      const finish = startWithUpdates('bash', ['first', 'last']);
      const result = 'last\ntail\n\n[Showing lines 2-2001 of 2001. Full output: /tmp/out]\n\nCommand exited with code 1';
      expect(finish(result, true)).toMatchObject({ result, isError: true });
    });

    it('preserves a block reason even after Bash progress', () => {
      const finish = startWithUpdates('bash', ['preview']);
      adapter.setBlockReason('call_1', 'blocked');
      expect(finish('failed', true).result).toBe('blocked');
    });

    it('prefers an error result over extension-tool progress', () => {
      startWithUpdates('extension_tool', ['working']);
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: 'extension_tool',
        result: { details: { errorMessage: 'The extension failed' } },
        isError: true,
      } as any))[0];
      expect(result).toMatchObject({ result: 'The extension failed', isError: true });
    });

    it('keeps extension-tool progress when failure has no explanation', () => {
      const finish = startWithUpdates('extension_tool', ['working']);
      expect(finish('', true).result).toBe('working');
    });

    it('uses an extension block reason after progress', () => {
      const finish = startWithUpdates('extension_tool', ['working']);
      adapter.setBlockReason('call_1', 'Permission denied');
      expect(finish('', true).result).toBe('Permission denied');
    });

    it('uses a short success message for image-only results', () => {
      const call = { toolCallId: 'image-only', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_update', ...call,
        partialResult: { content: [{ type: 'text', text: 'working' }] },
      } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'image-only',
        result: { content: [{ type: 'image', data: 'base64-image-data', mimeType: 'image/png' }] },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('Success');
      expect(result.result).not.toContain('base64-image-data');
    });

    it('uses a short success message for results with details only', () => {
      const call = { toolCallId: 'details-only', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_update', ...call,
        partialResult: { content: [{ type: 'text', text: 'working' }] },
      } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'details-only',
        result: { details: { structured: { value: 42 } } },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('Success');
    });

    it('uses a short success message for an empty text block with an image', () => {
      const call = { toolCallId: 'empty-text-image', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_update', ...call,
        partialResult: { content: [{ type: 'text', text: 'working' }] },
      } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: call.toolCallId,
        result: {
          content: [
            { type: 'text', text: '' },
            { type: 'image', data: 'base64-image-data', mimeType: 'image/png' },
          ],
        },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('Success');
    });

    it('uses a short success message for an empty text block with details', () => {
      const call = { toolCallId: 'empty-text-details', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: call.toolCallId,
        result: { content: [{ type: 'text', text: '' }], details: { structured: { value: 42 } } },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('Success');
    });

    it('omits empty text blocks when joining tool result text', () => {
      const call = { toolCallId: 'joined-text', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: call.toolCallId,
        result: { content: [
          { type: 'text', text: '' },
          { type: 'text', text: 'hi' },
          { type: 'text', text: '' },
          { type: 'text', text: 'there' },
        ] },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('hi\nthere');
    });

    it('keeps an all-empty text result as an empty string', () => {
      const call = { toolCallId: 'all-empty-text', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: call.toolCallId,
        result: { content: [{ type: 'text', text: '' }, { type: 'text', text: '' }] },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('');
    });

    it('uses the latest progress when the final result has an empty text block', () => {
      const call = { toolCallId: 'empty-text-after-progress', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_update', ...call,
        partialResult: { content: [{ type: 'text', text: 'working' }] },
      } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: call.toolCallId,
        result: { content: [{ type: 'text', text: '' }] },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('working');
    });

    it('uses the latest progress when the final result is whitespace text', () => {
      const call = { toolCallId: 'whitespace-after-progress', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_update', ...call,
        partialResult: { content: [{ type: 'text', text: 'working' }] },
      } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: call.toolCallId,
        result: { content: [{ type: 'text', text: ' \n' }] },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('working');
    });

    it('preserves whitespace text when there is no progress', () => {
      const call = { toolCallId: 'whitespace-without-progress', toolName: 'extension_tool', args: {} };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      const result = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: call.toolCallId,
        result: { content: [{ type: 'text', text: '\n \n' }] },
        isError: false,
      } as any))[0];
      expect(result.result).toBe('\n \n');
    });

    it('prefers the final result even when progress looks cumulative', () => {
      const finish = startWithUpdates('delta_tool', ['A', 'AB', 'ABC']);
      expect(finish('done').result).toBe('done');
    });

    it('should project subagent progress without using it as the tool result', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const call = { toolCallId: 'subagent-call', toolName: 'subagent', args: { task: 'inspect' } };
      collect(adapter.adaptEvent({ type: 'tool_execution_start', ...call } as any));
      const update = (progress: unknown) => collect(adapter.adaptEvent({
        type: 'tool_execution_update', ...call,
        partialResult: { content: [], details: { kind: 'storyflow-subagent', progress } },
      } as any));

      expect(update({ step: 2, currentTool: 'bash', filesWritten: 1, startedAt: 10 })).toEqual([{
        type: 'subagent_progress',
        toolUseId: 'subagent-call',
        progress: { step: 2, currentTool: 'Bash', filesWritten: 1, startedAt: 10 },
      }]);
      expect(update({ step: 3, filesWritten: 1, startedAt: 10 })).toEqual([{
        type: 'subagent_progress',
        toolUseId: 'subagent-call',
        progress: { step: 3, filesWritten: 1, startedAt: 10 },
      }]);
      for (const invalid of [undefined, {}, { step: 0, filesWritten: 0, startedAt: 1 }, { step: 1, filesWritten: '1', startedAt: 1 }]) {
        expect(update(invalid)).toEqual([]);
      }

      const [result] = collect(adapter.adaptEvent({
        type: 'tool_execution_end', ...call, isError: true,
        result: { content: [{ type: 'text', text: 'Subagent execution aborted' }], details: {} },
      } as any));
      expect(result).toMatchObject({ type: 'tool_result', result: 'Subagent execution aborted', isError: true });
    });

    it('should preserve the final result of an atomic subagent call', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'subagent-call',
        toolName: 'subagent',
        args: { task: 'inspect', capability: 'read_only' },
      } as any));

      collect(adapter.adaptEvent({
        type: 'tool_execution_update',
        toolCallId: 'subagent-call',
        toolName: 'subagent',
        args: {},
        partialResult: { content: [{ type: 'text', text: 'working' }] },
      }));

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'subagent-call',
        result: {
          content: [{ type: 'text', text: 'final finding' }],
          details: {
            kind: 'storyflow-subagent',
            result: {
              task: 'inspect',
              capability: 'read_only',
              status: 'completed',
              output: 'final finding',
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cost: 0,
              },
            },
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              cost: 0,
            },
          },
        },
        isError: false,
      } as any));

      expect(events[0].result).toBe('final finding');
    });

    it('should use description as intent for bash tools', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: { command: 'npm test', description: 'Run unit tests' },
      } as any));

      expect(events[0].intent).toBe('Run unit tests');
    });

    it('should classify bash cat commands as Read tool starts', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: { command: 'cat /path/to/file.ts' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].toolName).toBe('Read');
      expect(events[0].displayName).toBe('Read File');
    });

    it('should reset hasEmittedFinalText after tool_execution_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Emit final text
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'toolUse', content: 'Checking...' },
      } as any));

      // Tool execution
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'read',
        args: {},
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 't1',
        result: 'ok',
        isError: false,
      } as any));

      // Another text after tool — should succeed
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Done!' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].text).toBe('Done!');
    });
  });

  // ============================================================
  // Session-level events
  // ============================================================

  describe('session events', () => {
    it('should emit status for compaction_start', () => {
      const events = collect(adapter.adaptEvent({
        type: 'compaction_start',
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'status',
        message: 'Compacting context...',
        statusType: 'compacting',
      });
    });

    it('should report the compacted context estimate without changing turn input', () => {
      adapter.setContextWindow(131_072);
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Complete response',
          usage: {
            input: 100_000,
            output: 100,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 100_100,
            cost: { total: 0.1 },
          },
        },
      } as any));

      const events = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: { estimatedTokensAfter: 20_000 },
        aborted: false,
      } as any));

      expect(events).toEqual([
        {
          type: 'info',
          message: 'Compacted context to fit within limits',
          statusType: 'compaction_complete',
        },
        {
          type: 'usage_update',
          usage: {
            contextTokens: 20_000,
            contextWindow: 131_072,
          },
        },
      ]);
      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([{
        type: 'complete',
        usage: {
          inputTokens: 100_000,
          outputTokens: 100,
          modelCalls: 1,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          costUsd: 0.1,
          contextTokens: 20_000,
          contextWindow: 131_072,
        },
      }]);
    });

    it('should emit error for failed compaction_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        errorMessage: 'Out of memory',
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'error',
        message: 'Context compaction failed: Out of memory',
      });
    });

    it('should emit nothing for aborted compaction', () => {
      const events = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: true,
      } as any));

      expect(events).toHaveLength(0);
    });

    it('should hide an exhausted-recovery failure before agent_start', () => {
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: true,
        reason: 'overflow',
      } as any))).toEqual([]);
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        reason: 'overflow',
        errorMessage: 'Truncated response recovery failed after one compact-and-retry attempt.',
      } as any))).toEqual([]);

      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        reason: 'overflow',
        errorMessage: 'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.',
      } as any))).toEqual([]);
    });

    it('should keep a real context overflow failure after agent_start', () => {
      adapter.startTurn();
      collect(adapter.adaptEvent({ type: 'agent_start' } as any));
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        reason: 'overflow',
        errorMessage: 'Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.',
      } as any))).toEqual([{
        type: 'error',
        message: 'Context compaction failed: Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.',
      }]);
    });

    it('should keep an exhausted-recovery failure after agent_start', () => {
      adapter.startTurn();
      expect(collect(adapter.adaptEvent({ type: 'agent_start' } as any))).toEqual([]);
      expect(collect(adapter.adaptEvent({ type: 'compaction_start', reason: 'overflow' } as any))).toHaveLength(1);
      // A successful compact-and-retry must not make the next exhausted
      // recovery failure look stale.
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: { summary: 'summary', estimatedTokensAfter: 10 },
        aborted: false,
        reason: 'overflow',
      } as any))).toHaveLength(2);
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        reason: 'overflow',
        errorMessage: 'Truncated response recovery failed after one compact-and-retry attempt.',
      } as any))).toEqual([{
        type: 'error',
        message: 'Context compaction failed: Truncated response recovery failed after one compact-and-retry attempt.',
      }]);
    });

    it('should keep a custom-only turn recovery failure after agent_start', () => {
      adapter.startTurn();
      expect(collect(adapter.adaptEvent({ type: 'message_start', message: { role: 'custom', content: 'extension' } } as any))).toEqual([]);
      expect(collect(adapter.adaptEvent({ type: 'agent_start' } as any))).toEqual([]);
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        reason: 'overflow',
        errorMessage: 'Truncated response recovery failed after one compact-and-retry attempt.',
      } as any))).toEqual([{
        type: 'error',
        message: 'Context compaction failed: Truncated response recovery failed after one compact-and-retry attempt.',
      }]);
    });

    it('should leave final failure projection to message_end when auto_retry_end fails', () => {
      const finalEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '401 Unauthorized',
        },
      } as any));
      const retryEndEvents = collect(adapter.adaptEvent({
        type: 'auto_retry_end',
        success: false,
        finalError: 'Max retries exceeded',
      } as any));

      expect(finalEvents).toHaveLength(1);
      expect(finalEvents[0]).toMatchObject({
        type: 'typed_error',
        error: { code: 'invalid_api_key' },
      });
      expect(retryEndEvents).toEqual([]);
    });

    it('should emit nothing for successful auto_retry_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'auto_retry_end',
        success: true,
      } as any));

      expect(events).toHaveLength(0);
    });

    it('should emit nothing for queue_update', () => {
      const events = collect(adapter.adaptEvent({
        type: 'queue_update',
        steering: ['Focus on tests'],
        followUp: ['Then summarize the diff'],
      } as any));

      expect(events).toHaveLength(0);
    });

    it('should emit nothing for entry_appended', () => {
      const events = collect(adapter.adaptEvent({ type: 'entry_appended' }));

      expect(events).toHaveLength(0);
    });
  });

  // ============================================================
  // Full multi-turn flow
  // ============================================================

  describe('full multi-turn flow', () => {
    it('should handle intermediate → tool → final message flow', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // 1. Intermediate commentary
      const intermediateEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Let me check the file...',
        },
      } as any));

      // 2. Tool execution
      const toolStartEvents = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'read',
        args: { path: '/src/index.ts' },
      } as any));

      const toolEndEvents = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: 'file contents here',
        isError: false,
      } as any));

      // 3. Final response
      const finalEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'The file contains your code.',
        },
      } as any));

      // Verify complete flow
      expect(intermediateEvents[0]).toMatchObject({
        type: 'text_complete',
        isIntermediate: true,
        text: 'Let me check the file...',
      });
      expect(toolStartEvents[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Read',
      });
      expect(toolEndEvents[0]).toMatchObject({
        type: 'tool_result',
        toolName: 'Read',
      });
      expect(finalEvents[0]).toMatchObject({
        type: 'text_complete',
        isIntermediate: false,
        text: 'The file contains your code.',
      });

      // All events should have pi-turn-1 prefix
      expect(intermediateEvents[0].turnId).toMatch(/^pi-turn-1/);
      expect(toolStartEvents[0].turnId).toMatch(/^pi-turn-1/);
      expect(finalEvents[0].turnId).toMatch(/^pi-turn-1/);
    });
  });

  // ============================================================
  // Pi-owned overflow recovery
  // ============================================================
  //
  // Pi owns compact-and-retry and emits agent_settled after the full lifecycle.
  // The adapter only hides the transient overflow error and projects one final
  // complete event.

  describe('model calls', () => {
    const report = (call: object) => collect(adapter.adaptEvent({ type: 'model_call', call } as any));

    it('keeps the latest report per call in order, without emitting events', () => {
      adapter.startTurn();
      expect(report({ modelCallId: 'a', attempt: 0 })).toEqual([]);
      report({ modelCallId: 'b', attempt: 0, stopReason: 'toolUse', durationMs: 5 });
      report({ modelCallId: 'a', attempt: 1, stopReason: 'stop', durationMs: 9 });
      expect(adapter.getTurnModelCalls()).toEqual([
        { modelCallId: 'a', attempt: 1, stopReason: 'stop', durationMs: 9 },
        { modelCallId: 'b', attempt: 0, stopReason: 'toolUse', durationMs: 5 },
      ]);
      collect(adapter.adaptEvent({ type: 'agent_settled' } as any));
      expect(adapter.getTurnModelCalls()).toHaveLength(2);
      adapter.startTurn();
      expect(adapter.getTurnModelCalls()).toEqual([]);
    });
  });

  describe('overflow recovery', () => {
    const overflowMessage = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: 'Your input exceeds the context window of this model. Please adjust your input and try again. (context_length_exceeded)',
    };

    it('keeps an API error 400 context overflow in native overflow recovery', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          ...overflowMessage,
          errorMessage: 'API error (400): Your input exceeds the context window of this model. (context_length_exceeded)',
        },
      } as any));

      expect(events).toEqual([]);
    });

    it('surfaces a recovered turn and completes once at agent_settled', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const errEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: overflowMessage,
      } as any));
      expect(errEvents).toHaveLength(0);
      const heldAgentEnd = collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(heldAgentEnd).toHaveLength(0);
      const startEvents = collect(adapter.adaptEvent({ type: 'compaction_start' } as any));
      expect(startEvents).toMatchObject([{ type: 'status', message: 'Compacting context...', statusType: 'compacting' }]);
      const endEvents = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: { /* compaction result */ },
        aborted: false,
      } as any));
      expect(endEvents).toMatchObject([{
        type: 'info',
        message: 'Compacted context to fit within limits',
        statusType: 'compaction_complete',
      }]);
      const recoveredText = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Recovered answer' },
      } as any));
      expect(recoveredText).toMatchObject([{ type: 'text_complete', text: 'Recovered answer' }]);
      expect(collect(adapter.adaptEvent({ type: 'agent_end' } as any))).toEqual([]);
      const settled = collect(adapter.adaptEvent({ type: 'agent_settled' } as any));
      expect(settled).toMatchObject([{ type: 'complete' }]);

      const allYields = [...errEvents, ...heldAgentEnd, ...startEvents, ...endEvents, ...recoveredText, ...settled];
      const errorYields = allYields.filter(e => e.type === 'error' || e.type === 'typed_error');
      expect(errorYields).toHaveLength(0);
    });

    it('reports compaction failure and still completes only at agent_settled', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({ type: 'message_end', message: overflowMessage } as any));
      collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      collect(adapter.adaptEvent({ type: 'compaction_start' } as any));
      const failureEvents = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        errorMessage: 'Out of memory during summary',
      } as any));

      expect(failureEvents).toEqual([
        { type: 'error', message: 'Context compaction failed: Out of memory during summary' },
      ]);
      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
        { type: 'complete' },
      ]);
    });

    it('surfaces the original overflow if Pi settles without recovery events', () => {
      collect(adapter.adaptEvent({ type: 'message_end', message: overflowMessage } as any));
      collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
        { type: 'error', message: overflowMessage.errorMessage },
        { type: 'complete' },
      ]);
    });

    it('non-overflow regression: rate-limit error preserves existing behavior', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Rate limit exceeded; please try again in 30s',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toMatch(/^(error|typed_error)$/);
      expect(collect(adapter.adaptEvent({ type: 'agent_end' } as any))).toEqual([]);
      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
        { type: 'complete' },
      ]);
    });

    it('SDK race signature: friendly message instead of raw stack', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({ type: 'message_end', message: overflowMessage } as any));
      collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      collect(adapter.adaptEvent({ type: 'compaction_start' } as any));

      const events = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        errorMessage: "Auto-compaction failed: undefined is not an object (evaluating 'this._autoCompactionAbortController.signal')",
      } as any));

      expect(events).toEqual([
        { type: 'error', message: 'Auto-compaction hit a transient error. Try /compact manually.' },
      ]);
      // The raw `_autoCompactionAbortController.signal` text is not in any yield.
      const allMessages = events.map((e: any) => e.message ?? '').join(' ');
      expect(allMessages).not.toMatch(/_autoCompactionAbortController/);
      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
        { type: 'complete' },
      ]);
    });
  });
});

test('real Pi Gemini stream conversion reaches the adapter unchanged', async () => {
  for (const reason of ['SAFETY', 'RECITATION', 'MALFORMED_FUNCTION_CALL'] as const) {
    const message = await runGeminiResponse({ candidates: [{ finishReason: reason }] });
    expect(message.stopReason).toBe('error');
    const events = adaptGeminiMessage(message);
    expect(events).toContainEqual({ type: 'error', message: `Provider stopped with: ${reason}` });
    expect(events).toContainEqual(expect.objectContaining({ type: 'complete', status: 'failed', stopReason: 'error' }));
    expect(events.some((event) => event.message?.includes('no content'))).toBe(false);
  }

  const blocked = await runGeminiResponse({ promptFeedback: { blockReason: 'JAILBREAK' } });
  const blockedEvents = adaptGeminiMessage(blocked);
  expect(blockedEvents).toContainEqual({ type: 'error', message: 'Google prompt blocked: JAILBREAK' });
  expect(blockedEvents).toContainEqual(expect.objectContaining({ type: 'complete', status: 'failed', stopReason: 'error' }));
  expect(blockedEvents.some((event) => event.message?.includes('no content'))).toBe(false);

  const imageOther = await runGeminiResponse({ candidates: [{ finishReason: 'IMAGE_OTHER' }] });
  expect(imageOther.stopReason).toBe('error');

  const empty = await runGeminiResponse({ candidates: [{ finishReason: 'STOP' }] });
  expect(empty.stopReason).toBe('stop');
  expect(adaptGeminiMessage(empty)).toContainEqual(expect.objectContaining({ type: 'error', message: expect.stringContaining('no content') }));
});

describe('settled output integrity', () => {
  it('defers length until settlement and permits native recovery', () => {
    const adapter = new PiEventAdapter();
    adapter.startTurn();
    const message = (stopReason: string, content: unknown[]) => ({ type: 'message_end', message: { role: 'assistant', model: 'fixture', stopReason, content } }) as any;
    expect(collect(adapter.adaptEvent(message('length', [{ type: 'text', text: 'partial' }]))).some(e => e.type === 'error')).toBe(false);
    collect(adapter.adaptEvent(message('stop', [{ type: 'text', text: 'complete' }])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([{ type: 'complete', status: 'completed', stopReason: 'stop', model: 'fixture' }]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('length', [{ type: 'thinking', thinking: 'only reasoning' }])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([{ type: 'error' }, { type: 'complete', status: 'incomplete', stopReason: 'length' }]);
    for (const content of [[], [{ type: 'thinking', thinking: 'only reasoning' }], [{ type: 'text', text: '' }]]) {
      adapter.startTurn();
      collect(adapter.adaptEvent(message('stop', content)));
      expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
        { type: 'error', message: expect.stringContaining('no content') },
        { type: 'complete', status: 'incomplete', stopReason: 'stop' },
      ]);
    }
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-1', result: { content: [{ type: 'text', text: 'done' }] }, isError: false } as any));
    collect(adapter.adaptEvent(message('stop', [])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: expect.stringContaining('Previous completed steps') },
      { type: 'complete', status: 'incomplete' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('length', [])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: 'The output limit was reached. Send “Continue” to continue.' },
      { type: 'complete', status: 'incomplete', stopReason: 'length' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [
      { type: 'toolCall', id: 'call-details-success', name: 'read', arguments: {} },
      { type: 'toolCall', id: 'call-details-failure', name: 'web_search', arguments: {} },
    ])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-details-success', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-details-success', result: { content: [{ type: 'text', text: 'done' }] }, isError: false } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-details-failure', toolName: 'web_search', args: {} } as any));
    collect(adapter.adaptEvent({
      type: 'tool_execution_end',
      toolCallId: 'call-details-failure',
      result: { content: [{ type: 'text', text: 'failed' }], details: { isError: true } },
      isError: false,
    } as any));
    collect(adapter.adaptEvent(message('stop', [])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: expect.stringContaining('Previous completed steps') },
      { type: 'complete', status: 'incomplete', stopReason: 'stop' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-2', name: 'read', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-2', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-2', result: { content: [{ type: 'text', text: 'done' }] }, isError: false } as any));
    collect(adapter.adaptEvent(message('length', [{ type: 'thinking', thinking: 'only reasoning' }])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: 'The output limit was reached. Previous completed steps are preserved. Send “Continue” to continue.' },
      { type: 'complete', status: 'incomplete', stopReason: 'length' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-3', name: 'read', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-3', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-3', result: { content: [{ type: 'text', text: 'denied' }] }, isError: true } as any));
    collect(adapter.adaptEvent(message('stop', [])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: 'The model returned no content this time. Send “Continue”.' },
      { type: 'complete', status: 'incomplete', stopReason: 'stop' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-5', name: 'read', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-5', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-5', result: { content: [{ type: 'text', text: 'failed' }] }, isError: true } as any));
    collect(adapter.adaptEvent(message('length', [{ type: 'thinking', thinking: 'only reasoning' }])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: 'The output limit was reached. Send “Continue” to continue.' },
      { type: 'complete', status: 'incomplete', stopReason: 'length' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-details-error', name: 'web_search', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-details-error', toolName: 'web_search', args: {} } as any));
    collect(adapter.adaptEvent({
      type: 'tool_execution_end',
      toolCallId: 'call-details-error',
      result: { content: [{ type: 'text', text: 'failed' }], details: { isError: true } },
      isError: false,
    } as any));
    collect(adapter.adaptEvent(message('stop', [])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: 'The model returned no content this time. Send “Continue”.' },
      { type: 'complete', status: 'incomplete', stopReason: 'stop' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-details-error-length', name: 'web_search', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-details-error-length', toolName: 'web_search', args: {} } as any));
    collect(adapter.adaptEvent({
      type: 'tool_execution_end',
      toolCallId: 'call-details-error-length',
      result: { content: [{ type: 'text', text: 'failed' }], details: { isError: true } },
      isError: false,
    } as any));
    collect(adapter.adaptEvent(message('length', [])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: 'The output limit was reached. Send “Continue” to continue.' },
      { type: 'complete', status: 'incomplete', stopReason: 'length' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-6', name: 'read', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-6', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-6', result: { content: [{ type: 'text', text: 'done' }] }, isError: false } as any));
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-7', name: 'read', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-7', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-7', result: { content: [{ type: 'text', text: 'failed' }] }, isError: true } as any));
    collect(adapter.adaptEvent(message('stop', [])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: expect.stringContaining('Previous completed steps') },
      { type: 'complete', status: 'incomplete', stopReason: 'stop' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('toolUse', [{ type: 'toolCall', id: 'call-4', name: 'read', arguments: {} }])));
    collect(adapter.adaptEvent({ type: 'tool_execution_start', toolCallId: 'call-4', toolName: 'read', args: {} } as any));
    collect(adapter.adaptEvent({ type: 'tool_execution_end', toolCallId: 'call-4', result: { content: [{ type: 'text', text: 'not run' }] }, isError: true } as any));
    collect(adapter.adaptEvent(message('length', [{ type: 'text', text: 'partial' }])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toMatchObject([
      { type: 'error', message: 'The generated content reached the output limit. Generated content is preserved. Send “Continue”.' },
      { type: 'complete', status: 'incomplete', stopReason: 'length' },
    ]);
    adapter.startTurn();
    collect(adapter.adaptEvent(message('stop', [{ type: 'text', text: 'normal reply' }])));
    expect(collect(adapter.adaptEvent({ type: 'agent_settled' } as any))).toEqual([
      { type: 'complete', status: 'completed', stopReason: 'stop', model: 'fixture' },
    ]);
  });
});
