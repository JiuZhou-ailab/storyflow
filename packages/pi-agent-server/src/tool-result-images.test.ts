// input: Real Pi AgentSession, createPiToolRuntime proxy tools, and loopback providers
// output: End-to-end proof of same-turn screenshot delivery, text-only degradation, and image caps
// pos: Subprocess integration test for #438 inline tool-result images

import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PiToolExecuteResult } from '../../shared/src/agent/backend/pi/protocol.ts';
import {
  MAX_IMAGES_IN_CONTEXT,
  MAX_IMAGES_PER_TURN,
} from '../../shared/src/agent/tool-result-images.ts';
import { createPiToolRuntime } from './pi-tool-runtime.ts';
import { completion, fixture, protocolCompletion } from './managed-fallback.fixture.ts';

// Valid 1x1 PNG base64
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function openaiToolCallResponse(model: string, callId: string, toolName: string, args: Record<string, unknown>) {
  const chunks = [
    {
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: callId,
            type: 'function',
            function: { name: toolName, arguments: JSON.stringify(args) },
          }],
        },
        finish_reason: null,
      }],
    },
    {
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    },
  ];
  return new Response(
    chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function openaiTextResponse(model: string, text: string) {
  const chunks = [
    {
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    },
    {
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    },
  ];
  return new Response(
    chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function anthropicToolCallResponse(model: string, callId: string, toolName: string, args: Record<string, unknown>) {
  const events = [
    {
      type: 'message_start',
      message: { id: 'fixture', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 1, output_tokens: 0 } },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: callId, name: toolName, input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) },
    },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(
    events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function createRuntimeWithHostResponder(responder: (toolName: string, args: Record<string, unknown>) => PiToolExecuteResult) {
  const pendingPreToolUse = new Map<string, { resolve(r: { action: string; input?: Record<string, unknown>; reason?: string }): void }>();
  const pendingToolExecutions = new Map<string, { resolve(result: PiToolExecuteResult): void }>();
  let sessionRef: import('@earendil-works/pi-coding-agent').AgentSession | null = null;

  const runtime = createPiToolRuntime({
    getConfig: () => null,
    getProxyToolDefs: () => [{
      name: 'mcp__session__browser_tool',
      description: 'Browser control tool',
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    }],
    pendingPreToolUse,
    pendingToolExecutions,
    pendingConversationRewinds: new Map(),
    send(msg) {
      if (msg.type === 'pre_tool_use_request') {
        queueMicrotask(() => {
          pendingPreToolUse.get(msg.requestId)?.resolve({ action: 'allow' });
        });
      } else if (msg.type === 'tool_execute_request') {
        queueMicrotask(() => {
          pendingToolExecutions.get(msg.requestId)?.resolve(responder(msg.toolName, msg.args));
        });
      }
    },
    debug() {},
    async runMiniCompletion() { return null; },
    async preExecuteCallLlm() { return { text: '' }; },
  });

  const hooks = runtime.createSessionToolHooks({
    getSession: () => sessionRef,
    getUserRequest: () => '',
    intentByCallId: new Map(),
    toolResultTokens: 0,
  });

  return {
    tools: runtime.buildProxyTools(),
    hooks,
    setSession(s: import('@earendil-works/pi-coding-agent').AgentSession) { sessionRef = s; },
  };
}

describe('Pi tool-result inline images end-to-end', () => {
  it('delivers browser screenshot inline to a vision model in the same turn without a second read-image round', async () => {
    const harness = createRuntimeWithHostResponder(() => ({
      content: 'Screenshot captured (120 B PNG)\nSaved screenshot: /tmp/browser-screenshot.png',
      isError: false,
      images: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
    }));

    await fixture(async f => {
      harness.setSession(f.session);
      await f.session.prompt('Take a screenshot and tell me what is on the page.');
      await f.session.waitForIdle();

      // Exactly 2 LLM calls in one turn: call #1 invokes screenshot, call #2 sees image & replies directly.
      expect(f.requests).toHaveLength(2);
      const secondReqMessages = f.requests[1]!.body.messages as Array<{ role: string; content: unknown }>;
      const imageBlocks = secondReqMessages.flatMap(m =>
        Array.isArray(m.content)
          ? m.content.filter((b: any) => b?.type === 'image_url')
          : [],
      );
      expect(imageBlocks).toHaveLength(1);
      expect((imageBlocks[0] as any).image_url.url).toBe(`data:image/png;base64,${SAMPLE_PNG_BASE64}`);
      expect(f.session.getLastAssistantText()).toBe('I can see the screenshot directly in this turn.');
    }, (model, index) => {
      if (index === 1) {
        return openaiToolCallResponse(model, 'call-shot-1', 'mcp__session__browser_tool', { command: 'screenshot' });
      }
      return openaiTextResponse(model, 'I can see the screenshot directly in this turn.');
    }, harness.hooks, {
      tools: harness.tools,
      models: ['vision-model'],
      catalog: [{
        id: 'vision-model',
        name: 'Vision Model',
        description: '',
        provider: 'pi',
        contextWindow: 128_000,
        supportsImages: true,
        supportsThinking: false,
        fallbackCapabilities: { maxOutputTokens: 8192, tools: true, structuredOutput: 'prompt' },
      }],
    });
  });

  it('keeps text-only saved path degradation when model does not support images', async () => {
    const harness = createRuntimeWithHostResponder(() => ({
      content: 'Screenshot captured (120 B PNG)\nSaved screenshot: /tmp/browser-screenshot.png',
      isError: false,
      // Even if host sent images defensively, Pi subprocess must still strip them for text-only models.
      images: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
    }));

    await fixture(async f => {
      harness.setSession(f.session);
      await f.session.prompt('Take a screenshot.');
      await f.session.waitForIdle();

      expect(f.requests).toHaveLength(2);
      const serialized = JSON.stringify(f.requests[1]!.body.messages);
      expect(serialized).toContain('Saved screenshot: /tmp/browser-screenshot.png');
      expect(serialized).not.toContain('image_url');
      expect(serialized).not.toContain(SAMPLE_PNG_BASE64);
    }, (model, index) => {
      if (index === 1) {
        return openaiToolCallResponse(model, 'call-shot-textonly', 'mcp__session__browser_tool', { command: 'screenshot' });
      }
      return completion(model);
    }, harness.hooks, {
      tools: harness.tools,
      models: ['text-only-model'],
      catalog: [{
        id: 'text-only-model',
        name: 'Text Only Model',
        description: '',
        provider: 'pi',
        contextWindow: 128_000,
        supportsImages: false,
        supportsThinking: false,
        fallbackCapabilities: { maxOutputTokens: 8192, tools: true, structuredOutput: 'prompt' },
      }],
    });
  });

  it('caps context tool-result images at 6 across turns while preserving saved paths', async () => {
    let shotSeq = 0;
    const harness = createRuntimeWithHostResponder(() => {
      shotSeq += 1;
      return {
        content: `Screenshot #${shotSeq}\nSaved screenshot: /tmp/shot-${shotSeq}.png`,
        isError: false,
        images: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
      };
    });

    await fixture(async f => {
      harness.setSession(f.session);
      // Run 8 turns, each taking 1 screenshot
      for (let turn = 1; turn <= 8; turn += 1) {
        await f.session.prompt(`Capture step ${turn}`);
        await f.session.waitForIdle();
      }

      expect(shotSeq).toBe(8);
      // On the final LLM call (after screenshot #8), provider must receive at most MAX_IMAGES_IN_CONTEXT (6) images.
      const lastMessages = f.requests.at(-1)!.body.messages as Array<{ role: string; content: unknown }>;
      const imageBlocks = lastMessages.flatMap(m =>
        Array.isArray(m.content)
          ? m.content.filter((b: any) => b?.type === 'image_url')
          : [],
      );
      expect(imageBlocks).toHaveLength(MAX_IMAGES_IN_CONTEXT);
      const serialized = JSON.stringify(lastMessages);
      expect(serialized).toContain('Saved screenshot: /tmp/shot-1.png');
      expect(serialized).toContain(`context image limit (${MAX_IMAGES_IN_CONTEXT})`);
    }, (model, index) => {
      // Odd requests call screenshot; even requests reply OK.
      if (index % 2 === 1) {
        return openaiToolCallResponse(model, `call-shot-${index}`, 'mcp__session__browser_tool', { command: 'screenshot' });
      }
      return completion(model);
    }, harness.hooks, {
      tools: harness.tools,
      models: ['vision-model'],
      catalog: [{
        id: 'vision-model',
        name: 'Vision Model',
        description: '',
        provider: 'pi',
        contextWindow: 128_000,
        supportsImages: true,
        supportsThinking: false,
        fallbackCapabilities: { maxOutputTokens: 8192, tools: true, structuredOutput: 'prompt' },
      }],
    });
  });

  it('strips historical tool-result images when switching mid-session to a text-only Anthropic model', async () => {
    const harness = createRuntimeWithHostResponder(() => ({
      content: 'Saved screenshot: /tmp/anthropic-shot.png',
      isError: false,
      images: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
    }));

    await fixture(async f => {
      harness.setSession(f.session);
      // Turn 1 on vision model: takes a screenshot
      await f.session.prompt('Take a screenshot on vision model.');
      await f.session.waitForIdle();
      expect(JSON.stringify(f.requests[1]!.body.messages)).toContain('"type":"image"');

      // Switch mid-session to a text-only model on anthropic-messages
      const textOnlyModel = f.session.modelRuntime.getModel('fixture', 'claude-text-only')!;
      await f.session.setModel(textOnlyModel);

      await f.session.prompt('Summarize without vision.');
      await f.session.waitForIdle();

      const afterSwitchBody = JSON.stringify(f.requests.at(-1)!.body.messages);
      expect(afterSwitchBody).not.toContain('"type":"image"');
      expect(afterSwitchBody).toContain('Saved screenshot: /tmp/anthropic-shot.png');
      expect(afterSwitchBody).toContain('current model does not support image input');
    }, (model, index) => {
      if (index === 1) {
        return anthropicToolCallResponse(model, 'toolu_shot_1', 'mcp__session__browser_tool', { command: 'screenshot' });
      }
      return protocolCompletion('anthropic-messages', model);
    }, harness.hooks, {
      api: 'anthropic-messages',
      tools: harness.tools,
      models: ['claude-vision', 'claude-text-only'],
      catalog: [
        {
          id: 'claude-vision',
          name: 'Claude Vision',
          description: '',
          provider: 'anthropic',
          contextWindow: 200_000,
          supportsImages: true,
          supportsThinking: false,
          fallbackCapabilities: { maxOutputTokens: 8192, tools: true, structuredOutput: 'prompt' },
        },
        {
          id: 'claude-text-only',
          name: 'Claude Text Only',
          description: '',
          provider: 'anthropic',
          contextWindow: 200_000,
          supportsImages: false,
          supportsThinking: false,
          fallbackCapabilities: { maxOutputTokens: 8192, tools: true, structuredOutput: 'prompt' },
        },
      ],
    });
  });

  it('preserves inline images when postprocessToolResult truncates large text and enforces per-turn image cap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tool-img-postprocess-'));
    try {
      const runtime = createPiToolRuntime({
        getConfig: () => ({ workspaceRootPath: root, sessionId: 'fixture' } as any),
        getProxyToolDefs: () => [],
        pendingPreToolUse: new Map(),
        pendingToolExecutions: new Map(),
        pendingConversationRewinds: new Map(),
        send() {},
        debug() {},
        async runMiniCompletion() { return 'Summary of large metadata'; },
        async preExecuteCallLlm() { return { text: '' }; },
      });
      const hooks = new Map<string, any>();
      const extension = runtime.createSessionToolHooks({
        getSession: () => ({ agent: { state: { model: { input: ['text', 'image'], contextWindow: 128_000 } } } } as any),
        getUserRequest: () => '',
        intentByCallId: new Map(),
        toolResultTokens: 0,
      });
      await extension.factory({ on: (name: string, handler: any) => hooks.set(name, handler) } as any);

      hooks.get('turn_start')();
      const hugeMetadata = 'Annotated target geometry entry\n'.repeat(10_000);
      const first = await hooks.get('tool_result')({
        toolName: 'mcp__session__browser_tool',
        toolCallId: 'call-1',
        input: { command: 'screenshot --annotated' },
        content: [
          { type: 'text', text: hugeMetadata },
          { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
          { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
          { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
        ],
        isError: false,
      });

      // Large text was summarized/previewed, AND all 3 images survived!
      expect(first.content.filter((b: any) => b.type === 'image')).toHaveLength(3);
      expect(first.details.fullContentPath).toBeTruthy();

      // Second tool result in the SAME LLM turn bringing 3 more images → capped at remaining (4 - 3 = 1)
      const second = await hooks.get('tool_result')({
        toolName: 'mcp__demo__shots',
        toolCallId: 'call-2',
        input: {},
        content: [
          { type: 'text', text: 'More shots' },
          { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
          { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
          { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
        ],
        isError: false,
      });
      expect(second.content.filter((b: any) => b.type === 'image')).toHaveLength(MAX_IMAGES_PER_TURN - 3);
      expect(JSON.stringify(second.content)).toContain(`per-turn image limit (${MAX_IMAGES_PER_TURN})`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
