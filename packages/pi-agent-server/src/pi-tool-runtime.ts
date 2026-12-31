// input: Pi tool definitions, Host permission handshakes, and product rewind callbacks
// output: Hooked Pi tools plus correlated Host tool and rewind requests
// pos: Tool execution boundary shared by primary Pi sessions and Extensions

import type {
  AgentSession,
  AgentToolResult,
  ToolCallEvent,
  ToolDefinition,
  ToolResultEvent,
} from '@earendil-works/pi-coding-agent';
import type {
  ImageContent as PiImageContent,
  TextContent as PiTextContent,
} from '@earendil-works/pi-ai';
import { formatLlmQueryFailure, type LLMQueryResult } from '../../shared/src/agent/llm-tool.ts';
import { handleLargeResponse, estimateTokens, tokenLimitFor } from '../../shared/src/utils/large-response.ts';
import { getSessionPath } from '../../shared/src/sessions/storage.ts';
import { PI_TOOL_NAME_MAP } from '../../shared/src/agent/backend/pi/constants.ts';
import type {
  ConversationRewindBoundary,
  ConversationRewindRequest,
  ConversationRewindResult,
} from '../../shared/src/agent/backend/types.ts';
import type {
  PiInitMessage,
  PiOutboundMessage,
  PiProxyToolDefinition,
  PiToolExecuteResult,
} from '../../shared/src/agent/backend/pi/protocol.ts';
import {
  enforceToolResultImageBudget,
  pruneContextToolImages,
} from '../../shared/src/agent/tool-result-images.ts';
import { sanitizeMalformedToolHistory } from '../../shared/src/agent/backend/pi/history-sanitizer.ts';
import {
  PRODUCT_TREE_HEAD_TYPE,
  executeProductRewind,
} from './product-rewind.ts';
import { createToolHooks } from './tool-hooks.ts';

interface PiToolRuntimeContext {
  getConfig(): PiInitMessage | null;
  getProxyToolDefs(): PiProxyToolDefinition[];
  pendingPreToolUse: Map<string, {
    resolve(response: { action: string; input?: Record<string, unknown>; reason?: string }): void;
  }>;
  pendingToolExecutions: Map<string, {
    resolve(result: PiToolExecuteResult): void;
  }>;
  pendingConversationRewinds: Map<string, {
    resolve(result: ConversationRewindResult): void;
    reject(error: Error): void;
  }>;
  send(message: PiOutboundMessage): void;
  debug(message: string): void;
  runMiniCompletion(prompt: string): Promise<string | null>;
  preExecuteCallLlm(input: Record<string, unknown>): Promise<LLMQueryResult>;
}

export function createPiToolRuntime(context: PiToolRuntimeContext) {
  const {
    getConfig,
    getProxyToolDefs,
    pendingPreToolUse,
    pendingToolExecutions,
    pendingConversationRewinds,
    send,
    debug: debugLog,
    runMiniCompletion,
    preExecuteCallLlm,
  } = context;

interface SessionToolHookState {
  getSession(): AgentSession | null;
  getUserRequest(): string;
  intentByCallId: Map<string, string>;
  toolResultTokens: number;
  turnImageCount?: number;
}

function createSessionToolHooks(state: SessionToolHookState) {
  state.turnImageCount ??= 0;
  return createToolHooks({
    onTurnStart: () => {
      state.toolResultTokens = 0;
      state.turnImageCount = 0;
    },
    beforeToolCall: event => prepareToolInput(event, state.intentByCallId),
    afterToolCall: event => postprocessToolResult(event, state),
    onContext: (event, ctx) => {
      const model = ctx.model ?? state.getSession()?.agent.state.model;
      const supportsImages = model ? model.input.includes('image') : true;
      const sanitized = sanitizeMalformedToolHistory(event.messages, (kind, id) => {
        debugLog(`[history] dropped malformed ${kind}${id ? ` id=${id}` : ''}`);
      });
      const pruned = pruneContextToolImages(sanitized, { supportsImages });
      if (pruned) return { messages: pruned };
      return sanitized === event.messages ? undefined : { messages: sanitized };
    },
  });
}

/**
 * Shared permission enforcement for both coding tools and proxy tools.
 * Checks mode-manager rules and, in Ask mode, prompts the user via the
 * pending-permissions handshake. Throws on deny or block.
 */
/**
 * Send pre_tool_use_request to main process and wait for response.
 * Returns the (potentially modified) input if approved, throws if blocked.
 * All permission checking, transforms, and source activation happen in the main process.
 */
async function requestPreToolUseApproval(
  sdkToolName: string,
  input: Record<string, unknown>,
  toolCallId?: string,
): Promise<Record<string, unknown>> {
  const requestId = `pi-ptu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  send({
    type: 'pre_tool_use_request',
    requestId,
    toolName: sdkToolName,
    ...(toolCallId ? { toolCallId } : {}),
    input,
  });

  const response = await new Promise<{ action: string; input?: Record<string, unknown>; reason?: string }>((resolve) => {
    pendingPreToolUse.set(requestId, { resolve });
  });

  if (response.action === 'block') {
    throw new Error(response.reason || `Tool "${sdkToolName}" is not allowed`);
  }

  return response.action === 'modify' && response.input ? response.input : input;
}

async function prepareToolInput(
  event: ToolCallEvent,
  intentByCallId: Map<string, string>,
): Promise<Record<string, unknown>> {
  const sdkToolName = PI_TOOL_NAME_MAP[event.toolName] || event.toolName;
  let input: Record<string, unknown> = { ...event.input };
  const intent = typeof input.description === 'string' ? input.description : undefined;

  // Normalize Pi SDK parameter names for the shared permission pipeline.
  if ((sdkToolName === 'Write' || sdkToolName === 'Edit' || sdkToolName === 'MultiEdit' || sdkToolName === 'NotebookEdit')
      && typeof input.path === 'string' && !input.file_path) {
    input = { ...input, file_path: input.path };
  }

  const approvedInput = await requestPreToolUseApproval(sdkToolName, input, event.toolCallId);
  if (intent) intentByCallId.set(event.toolCallId, intent);
  return approvedInput;
}

async function postprocessToolResult(
  event: ToolResultEvent,
  state: SessionToolHookState,
): Promise<{
  content?: (PiTextContent | PiImageContent)[];
  details?: unknown;
  isError?: boolean;
} | void> {
  const intent = state.intentByCallId.get(event.toolCallId);
  state.intentByCallId.delete(event.toolCallId);
  if (event.isError) return;

  const sessionModel = state.getSession()?.agent.state.model;
  const supportsImages = sessionModel ? sessionModel.input.includes('image') : true;
  const imageBudget = enforceToolResultImageBudget(event.content, {
    supportsImages,
    usedImagesInTurn: state.turnImageCount ?? 0,
  });
  state.turnImageCount = (state.turnImageCount ?? 0) + imageBudget.addedImages;
  const effectiveContent = imageBudget.content;
  const keptImages = effectiveContent.filter(
    (content): content is PiImageContent => content.type === 'image',
  );

  const resultText = effectiveContent
    .filter((content): content is PiTextContent => content.type === 'text')
    .map(content => content.text)
    .join('');
  const modelContextWindow = sessionModel?.contextWindow;
  const resultTokens = estimateTokens(resultText);
  const remainingTokens = Math.max(0, tokenLimitFor(modelContextWindow) - state.toolResultTokens);
  const config = getConfig();
  if (resultTokens <= remainingTokens || !config) {
    state.toolResultTokens += resultTokens;
    return imageBudget.changed ? { content: effectiveContent } : undefined;
  }

  try {
    const sdkToolName = PI_TOOL_NAME_MAP[event.toolName] || event.toolName;
    const largeResult = await handleLargeResponse({
      text: resultText,
      sessionPath: getSessionPath(config.workspaceRootPath, config.sessionId),
      context: {
        toolName: sdkToolName,
        input: event.input,
        intent,
        userRequest: state.getUserRequest(),
      },
      // Read and generated text promise exact content; logs/search allow summaries.
      summarize: event.toolName === 'read' || event.toolName === 'mcp__session__call_llm' ? undefined : runMiniCompletion,
      contextWindow: modelContextWindow,
      thresholdTokens: remainingTokens,
    });

    if (largeResult) {
      state.toolResultTokens += estimateTokens(largeResult.message);
      return {
        content: [{ type: 'text', text: largeResult.message }, ...keptImages],
        details: { ...(event.details as object ?? {}), representation: largeResult.wasSummarized ? 'summary' : 'preview', fullContentPath: largeResult.filePath },
        isError: !largeResult.filePath || event.isError,
      };
    }
  } catch (error) {
    debugLog(
      `Large response handling failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  state.toolResultTokens += resultTokens;
  return imageBudget.changed ? { content: effectiveContent } : undefined;
}

function buildProxyTools(): ToolDefinition<any, any>[] {
  debugLog(`Building proxy tools from ${getProxyToolDefs().length} definitions: ${getProxyToolDefs().map(t => t.name).join(', ')}`);

  return getProxyToolDefs().map<ToolDefinition<any, any>>(def => ({
    name: def.name,
    label: def.name
      .replace(/^mcp__.*?__/, '')
      .replace(/_/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2'),
    description: def.description,
    // Pi SDK omits tools without promptSnippet from the system prompt's
    // "Available tools" section, making them invisible to the LLM.
    // Derive a snippet from the description so proxy tools are listed.
    promptSnippet: def.description.length > 200
      ? def.description.slice(0, 197) + '...'
      : def.description,
    parameters: def.inputSchema,
    execute: async (
      _toolCallId: string,
      params: any,
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: { model?: { input?: readonly string[] } },
    ): Promise<AgentToolResult<any>> => {
      if (def.name === 'mcp__session__call_llm' && params.outputPath === undefined) {
        try {
          const result = await preExecuteCallLlm(params as Record<string, unknown>);
          if (result.status && result.status !== 'completed') {
            return {
              content: [{ type: 'text', text: formatLlmQueryFailure(result) }],
              details: { isError: true, status: result.status, stopReason: result.stopReason },
              isError: true,
            };
          }
          const { text, ...details } = result;
          return {
            content: [{ type: 'text', text: text || '(Model returned empty response)' }],
            details,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`call_llm failed: ${message}`);
        }
      }

      const result = await requestHostTool(def.name, params as Record<string, unknown>);
      if (result.isError && def.name === 'mcp__session__call_llm') {
        return {
          content: [{ type: 'text', text: result.content || 'call_llm failed without a reason.' }],
          details: { isError: true },
          isError: true,
        };
      }
      if (result.isError) throw new Error(result.content);

      const supportsImages = ctx?.model?.input ? ctx.model.input.includes('image') : true;
      const inlineImages = supportsImages && result.images?.length ? result.images : [];

      return {
        content: [
          { type: 'text', text: result.content },
          ...inlineImages,
        ],
        details: result.isError ? { isError: true } : undefined,
      };
    },
  }));
}

function requestHostTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<PiToolExecuteResult> {
  const requestId = `proxy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const result = new Promise<PiToolExecuteResult>((resolve) => {
    pendingToolExecutions.set(requestId, { resolve });
  });
  send({ type: 'tool_execute_request', requestId, toolName, args });
  return result;
}

function requestConversationRewind(
  request: ConversationRewindRequest,
): Promise<ConversationRewindResult> {
  const requestId = `rewind-${request.phase}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const result = new Promise<ConversationRewindResult>((resolve, reject) => {
    pendingConversationRewinds.set(requestId, { resolve, reject });
  });
  send({ type: 'conversation_rewind_request', requestId, request });
  return result;
}

async function executeSessionRewind(
  session: AgentSession,
  targetId: string,
  options: Parameters<AgentSession['navigateTree']>[1],
  boundary: ConversationRewindBoundary,
) {
  return executeProductRewind(boundary, {
    prepare: async (preparedBoundary) => {
      const result = await requestConversationRewind({ phase: 'prepare', boundary: preparedBoundary });
      if (result.phase !== 'prepared') throw new Error(`Unexpected rewind prepare result: ${result.phase}`);
      return result;
    },
    navigate: () => session.navigateTree(targetId, options),
    currentLeaf: () => session.sessionManager.getLeafId(),
    restoreLeaf: async (leafId) => {
      if (!leafId) {
        session.sessionManager.resetLeaf();
        return;
      }
      const restored = await session.navigateTree(leafId, { summarize: false });
      if (restored.cancelled) throw new Error('Pi rewind rollback was cancelled');
    },
    appendHead: () => {
      session.sessionManager.appendCustomEntry(PRODUCT_TREE_HEAD_TYPE, { v: 1 });
    },
    commit: async ({ token, revision }) => {
      const result = await requestConversationRewind({
        phase: 'commit',
        token,
        expectedRevision: revision,
      });
      if (result.phase !== 'committed') throw new Error(`Unexpected rewind commit result: ${result.phase}`);
    },
    abort: async (token) => {
      const result = await requestConversationRewind({ phase: 'abort', token });
      if (result.phase !== 'aborted') throw new Error(`Unexpected rewind abort result: ${result.phase}`);
    },
  });
}


  return {
    createSessionToolHooks,
    buildProxyTools,
    requestHostTool,
    requestConversationRewind,
    executeSessionRewind,
  };
}
