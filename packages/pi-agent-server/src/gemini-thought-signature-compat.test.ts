// input: Pi cross-provider tool history and Google Gemini model metadata
// output: Regression coverage for Gemini 3 unsigned function-call replay
// pos: Dependency contract test for Pi's Google message adapter

import { describe, expect, it } from "bun:test";
import type { Context, Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/google-generative-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/google-shared";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function googleModel(
  id: string,
  provider = "google",
): Model<"google-generative-ai"> {
  return {
    id,
    name: id,
    api: "google-generative-ai",
    provider,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  };
}

function toolHistory(input: {
  provider: string;
  api: string;
  model: string;
  thoughtSignature?: string;
}): Context {
  return {
    messages: [
      { role: "user", content: "Inspect the active session.", timestamp: 1 },
      {
        role: "assistant",
        provider: input.provider,
        api: input.api,
        model: input.model,
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "get_session_info",
            arguments: {},
            ...(input.thoughtSignature
              ? { thoughtSignature: input.thoughtSignature }
              : {}),
          },
        ],
        usage,
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "get_session_info",
        content: [{ type: "text", text: '{"id":"session-1"}' }],
        isError: false,
        timestamp: 3,
      },
    ],
  };
}

function firstFunctionCallPart(
  model: Model<"google-generative-ai">,
  context: Context,
) {
  const contents = convertMessages(model, context);
  return contents
    .flatMap((content) => content.parts ?? [])
    .find((part) => part.functionCall);
}

function firstFunctionCallThoughtSignature(
  model: Model<"google-generative-ai">,
  context: Context,
) {
  return firstFunctionCallPart(model, context)?.thoughtSignature;
}

const readTool = {
  name: 'read',
  description: 'Read a file',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
};

async function runGeminiChunks(chunks: Record<string, unknown>[], tools: unknown[] = []) {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  const fetch = (async () => new Response(body, {
    headers: { "content-type": "text/event-stream" },
  })) as unknown as typeof globalThis.fetch;
  const events = [];
  const messages = [
    ...(tools.length > 0 ? [{ role: 'system', content: '', toolsAdded: tools, timestamp: 0 }] : []),
    { role: "user", content: "Inspect the active session.", timestamp: 1 },
  ];
  for await (const event of stream(
    googleModel("gemini-3.8-flash"),
    { messages } as Context,
    { apiKey: "fixture", maxRetries: 0, fetch },
  )) {
    events.push(event);
  }
  const terminal = events.find((event) => event.type === "done" || event.type === "error");
  if (!terminal) throw new Error("Gemini stream produced no terminal event");
  return terminal.type === "error" ? terminal.error : terminal.message;
}

describe("Gemini thought-signature compatibility", () => {
  it("supplies the missing first signature at each step of a Gemini 3.8 tool loop", () => {
    const model = googleModel("gemini-3.8-flash", "custom-endpoint");
    const context = toolHistory({
      provider: "deepseek",
      api: "openai-completions",
      model: "deepseek-v4-flash",
    });
    const [, assistant, result] = toolHistory({ ...model, model: model.id }).messages;
    if (assistant?.role !== "assistant" || result?.role !== "toolResult") {
      throw new Error("Expected a tool call and its result");
    }
    context.messages.push(
      {
        ...assistant,
        content: [
          { type: "text", text: "Checking both files." },
          { type: "toolCall", id: "call-2", name: "read", arguments: {} },
          { type: "toolCall", id: "call-3", name: "read", arguments: {} },
        ],
      },
      { ...result, toolCallId: "call-2", toolName: "read" },
      { ...result, toolCallId: "call-3", toolName: "read" },
    );

    const calls = convertMessages(model, context).flatMap((content) =>
      (content.parts ?? []).filter((part) => part.functionCall)
        .map((part) => [part.functionCall?.id, part.thoughtSignature]),
    );
    expect(calls).toEqual([
      ["call-1", "skip_thought_signature_validator"],
      ["call-2", "skip_thought_signature_validator"],
      ["call-3", undefined],
    ]);
  });

  it("preserves genuine Gemini signatures and leaves pre-Gemini-3 history unchanged", () => {
    const genuineSignature = "QUJDRA==";
    const nativeContext = toolHistory({
      provider: "google",
      api: "google-generative-ai",
      model: "gemini-3.1-pro-preview",
      thoughtSignature: genuineSignature,
    });
    const foreignContext = toolHistory({
      provider: "deepseek",
      api: "openai-completions",
      model: "deepseek-v4-flash",
    });

    expect(
      firstFunctionCallThoughtSignature(
        googleModel("gemini-3.1-pro-preview"),
        nativeContext,
      ),
    ).toBe(genuineSignature);
    expect(
      firstFunctionCallThoughtSignature(
        googleModel("gemini-2.5-pro"),
        foreignContext,
      ),
    ).toBeUndefined();
  });

  it("keeps a split tool call as one call instead of creating an empty-name sibling", async () => {
    const message = await runGeminiChunks([
      { candidates: [{ content: { parts: [{ functionCall: { id: 'call-read', name: "read", args: {} } }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { id: 'call-read', name: "", args: { path: "synthetic.md" } } }] } }] },
      { candidates: [{ finishReason: "STOP" }] },
    ], [readTool]);

    expect(message.content).toEqual([
      expect.objectContaining({
        type: "toolCall",
        name: "read",
        arguments: { path: "synthetic.md" },
      }),
    ]);
  });

  it("keeps independently streamed tool calls independent", async () => {
    const message = await runGeminiChunks([
      { candidates: [{ content: { parts: [{ functionCall: { name: "read", args: { path: "one.md" } } }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { name: "read", args: { path: "two.md" } } }] } }] },
      { candidates: [{ finishReason: "STOP" }] },
    ]);

    expect(message.content).toEqual([
      expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "one.md" } }),
      expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "two.md" } }),
    ]);
  });

  it("does not let an invalid empty-name fragment rewrite a completed call", async () => {
    const message = await runGeminiChunks([
      { candidates: [{ content: { parts: [{ functionCall: { id: 'call-read', name: "read", args: { path: "one.md" } } }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { id: 'call-read', name: "", args: { path: "invalid.md" } } }] } }] },
      { candidates: [{ finishReason: "STOP" }] },
    ], [readTool]);

    expect(message.content).toEqual([
      expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "one.md" } }),
    ]);
  });

  it("does not fill a parameterless tool from an empty-name fragment", async () => {
    const message = await runGeminiChunks([
      { candidates: [{ content: { parts: [{ functionCall: { id: 'call-info', name: 'get_session_info', args: {} } }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { id: 'call-info', name: '', args: { path: 'should-drop.md' } } }] } }] },
      { candidates: [{ finishReason: 'STOP' }] },
    ], [{ name: 'get_session_info', description: 'Session metadata', parameters: { type: 'object', properties: {} } }]);

    expect(message.content).toEqual([
      expect.objectContaining({ type: 'toolCall', name: 'get_session_info', arguments: {} }),
    ]);
  });

  it("drops an empty-name fragment when its ID cannot be tied to the pending call", async () => {
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      const message = await runGeminiChunks([
        { candidates: [{ content: { parts: [{ functionCall: { name: 'read', args: {} } }] } }] },
        { candidates: [{ content: { parts: [{ functionCall: { name: '', args: { path: 'unassociated.md' } } }] } }] },
        { candidates: [{ finishReason: 'STOP' }] },
      ]);

      expect(message.content).toEqual([
        expect.objectContaining({ type: 'toolCall', name: 'read', arguments: {} }),
      ]);
      expect(warnings).toEqual([
        [
          '[pi-ai] dropped unassociated Gemini empty-name functionCall fragment',
          { id: undefined },
        ],
      ]);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("removes malformed empty-name calls and their results while preserving valid calls", () => {
    const model = googleModel("gemini-3.8-flash", "custom-endpoint");
    const context: Context = {
      messages: [
        { role: "user", content: "Continue.", timestamp: 1 },
        {
          role: "assistant",
          provider: "deepseek",
          api: "openai-completions",
          model: "deepseek-v4-flash",
          content: [
            { type: "toolCall", id: "good", name: "read", arguments: {} },
            { type: "toolCall", id: "bad", name: "", arguments: { path: "synthetic.md" } },
          ],
          usage,
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "good",
          toolName: "read",
          content: [{ type: "text", text: "OK" }],
          isError: false,
          timestamp: 3,
        },
        {
          role: "toolResult",
          toolCallId: "bad",
          toolName: "",
          content: [{ type: "text", text: "should not be replayed" }],
          isError: false,
          timestamp: 4,
        },
      ],
    };

    const contents = convertMessages(model, context);
    expect(contents.flatMap((content) => content.parts ?? []).filter((part) => part.functionCall))
      .toEqual([{ functionCall: { name: "read", args: {}, id: "good" }, thoughtSignature: "skip_thought_signature_validator" }]);
    expect(contents.flatMap((content) => content.parts ?? []).filter((part) => part.functionResponse))
      .toEqual([{ functionResponse: { name: "read", response: { output: "OK" }, id: "good" } }]);
  });
});
