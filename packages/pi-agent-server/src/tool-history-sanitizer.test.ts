import { expect, test } from 'bun:test';
import { createPiToolRuntime } from './pi-tool-runtime.ts';

function contextHandlerFor(debugMessages: string[]) {
  const runtime = createPiToolRuntime({
    getConfig: () => null,
    getProxyToolDefs: () => [],
    pendingPreToolUse: new Map(),
    pendingToolExecutions: new Map(),
    pendingConversationRewinds: new Map(),
    send() {},
    debug(message) { debugMessages.push(message); },
    async runMiniCompletion() { return null; },
    async preExecuteCallLlm() { return { text: '' }; },
  });
  const hooks = new Map<string, (event: any, ctx: any) => any>();
  const extension = runtime.createSessionToolHooks({
    getSession: () => null,
    getUserRequest: () => '',
    intentByCallId: new Map(),
    toolResultTokens: 0,
  });
  void extension.factory({ on(name: string, handler: any) { hooks.set(name, handler); } } as any);
  return hooks.get('context')!;
}

test('cleans the same malformed history before OpenAI and Anthropic calls', () => {
  for (const provider of ['openai-completions', 'anthropic-messages']) {
    const debugMessages: string[] = [];
    const onContext = contextHandlerFor(debugMessages);
    const result = onContext({
      messages: [
        { role: 'user', content: 'Continue.', timestamp: 1 },
        {
          role: 'assistant',
          provider: 'google',
          api: 'google-generative-ai',
          model: 'gemini-3.8-flash',
          content: [
            { type: 'toolCall', id: 'good', name: 'read', arguments: {} },
            { type: 'toolCall', id: 'bad', name: '', arguments: { path: 'synthetic.md' } },
          ],
          timestamp: 2,
        },
        { role: 'toolResult', toolCallId: 'good', toolName: 'read', content: [{ type: 'text', text: 'OK' }], isError: false, timestamp: 3 },
        { role: 'toolResult', toolCallId: 'bad', toolName: '', content: [{ type: 'text', text: 'drop me' }], isError: false, timestamp: 4 },
      ],
    }, { model: { id: provider, input: ['text'] } });

    expect(result.messages.flatMap((message: any) => message.content ?? []).filter((block: any) => block.type === 'toolCall'))
      .toEqual([{ type: 'toolCall', id: 'good', name: 'read', arguments: {} }]);
    expect(result.messages.filter((message: any) => message.role === 'toolResult').map((message: any) => message.toolCallId))
      .toEqual(['good']);
    expect(debugMessages).toEqual([
      '[history] dropped malformed tool_call id=bad',
      '[history] dropped malformed tool_result id=bad',
    ]);
  }
});

test('keeps a valid result when a malformed call reuses its ID', () => {
  const debugMessages: string[] = [];
  const onContext = contextHandlerFor(debugMessages);
  const result = onContext({
    messages: [
      { role: 'assistant', content: [
        { type: 'toolCall', id: 'same', name: 'read', arguments: {} },
        { type: 'toolCall', id: 'same', name: '', arguments: { path: 'synthetic.md' } },
      ], timestamp: 1 },
      { role: 'toolResult', toolCallId: 'same', toolName: 'read', content: [{ type: 'text', text: 'OK' }], isError: false, timestamp: 2 },
    ],
  }, { model: { id: 'openai-completions', input: ['text'] } });

  expect(result.messages[0].content).toEqual([{ type: 'toolCall', id: 'same', name: 'read', arguments: {} }]);
  expect(result.messages[1].toolCallId).toBe('same');
  expect(debugMessages).toEqual(['[history] dropped malformed tool_call id=same']);
});
