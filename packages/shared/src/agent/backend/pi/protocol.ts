// input: Host commands, Pi runtime events, credentials, and request correlation identifiers
// output: Typed JSONL protocol and canonical model projection for runtime creation/refresh
// pos: Stable process boundary between Storyflow orchestration and the Pi execution runtime

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { ImageContent as PiImageContent } from '@earendil-works/pi-ai';
import type { ModelCallRecord } from '@craft-agent/core/types';
import type { ModelDefinition, CustomEndpointModelConfig } from '../../../config/models.ts';

export type { PiImageContent };

export interface PiToolExecuteResult {
  content: string;
  isError: boolean;
  images?: PiImageContent[];
}
import type { LLMQueryRequest, LLMQueryResult } from '../../llm-tool.ts';
import type {
  ConversationRewindRequest,
  ConversationRewindResult,
} from '../types.ts';
import type { ConversationRewindErrorCode } from '../../../protocol/dto.ts';
import type { AgentDiagnostic } from './diagnostics.ts';

export interface ModelFallbackNotice {
  from: string;
  to: string;
  /** Older subprocesses only reported switches after repeated failures. */
  reason?: 'consecutive_failure' | 'cooldown';
}

export type PiCredential =
  | { type: 'api_key'; key: string }
  | { type: 'oauth'; access: string; refresh: string; expires: number }
  | {
      type: 'iam';
      accessKeyId: string;
      secretAccessKey: string;
      region?: string;
      sessionToken?: string;
    };

export type PiCustomEndpointApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

/** One projection for initial creation and in-place refresh; capability fields must survive both. */
export function toPiCustomEndpointModelConfig(model: ModelDefinition | string): CustomEndpointModelConfig {
  if (typeof model === 'string') return model;
  const { id, contextWindow, thinkingLevelMap, thinkingFormat, fallbackCapabilities } = model;
  const supportsImages = typeof model.supportsImages === 'boolean' ? model.supportsImages : undefined;
  const supportsThinking = typeof model.supportsThinking === 'boolean' ? model.supportsThinking : undefined;
  if (!contextWindow && supportsImages === undefined && supportsThinking === undefined
    && thinkingLevelMap === undefined && thinkingFormat === undefined && fallbackCapabilities === undefined) return id;
  return {
    id,
    ...(contextWindow ? { contextWindow } : {}),
    ...(supportsImages !== undefined ? { supportsImages } : {}),
    ...(supportsThinking !== undefined ? { supportsThinking } : {}),
    ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
    ...(thinkingFormat !== undefined ? { thinkingFormat } : {}),
    ...(fallbackCapabilities !== undefined ? { fallbackCapabilities } : {}),
  };
}

export interface PiProxyToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface PiInitMessage {
  type: 'init';
  apiKey: string;
  model: string;
  cwd: string;
  thinkingLevel: string;
  workspaceRootPath: string;
  projectRoot?: string;
  sessionId: string;
  sessionPath: string;
  workingDirectory: string;
  plansFolderPath: string;
  miniModel?: string;
  agentDir?: string;
  providerType?: string;
  authType?: string;
  workspaceId?: string;
  baseUrl?: string;
  branchFromSdkSessionId?: string;
  branchFromSessionPath?: string;
  branchFromSdkTurnId?: string;
  customEndpoint?: { api: PiCustomEndpointApi; supportsImages?: boolean };
  customModels?: CustomEndpointModelConfig[];
  piAuth?: { provider: string; credential: PiCredential };
  chatGptPlan?: { modelIds: string[] };
  enable1MContext?: boolean;
  managedConnection?: { slug: string; autoFallback: boolean };
}

export interface PiRuntimeConfigUpdateMessage {
  type: 'update_runtime_config';
  id: string;
  model: string;
  providerType?: string;
  authType?: string;
  baseUrl?: string;
  customEndpoint?: { api: PiCustomEndpointApi; supportsImages?: boolean };
  customModels?: CustomEndpointModelConfig[];
  managedConnection?: PiInitMessage['managedConnection'];
}

export type PiInboundMessage =
  | PiInitMessage
  | {
      type: 'prompt';
      /** Omitted by clients using Pi's native follow-up behavior. */
      delivery?: 'newTurn' | 'recovery';
      id: string;
      message: string;
      systemPrompt: string;
      /** Applied through Pi's before_agent_start hook as transient system policy. */
      turnPolicy?: string;
      /** Applied through Pi's context hook as transient data, never appended to session messages. */
      turnContext?: string;
      images?: PiImageContent[];
      rewindBoundary?: {
        visibleUserMessageId?: string;
        retainThroughMessageId: string | null;
        draftText?: string;
      };
    }
  | { type: 'register_tools'; tools: PiProxyToolDefinition[] }
  | {
      type: 'tool_execute_response';
      requestId: string;
      result: PiToolExecuteResult;
    }
  | {
      type: 'pre_tool_use_response';
      requestId: string;
      action: 'allow' | 'block' | 'modify';
      input?: Record<string, unknown>;
      reason?: string;
    }
  | { type: 'abort' }
  /** origin only labels diagnostics; it never changes how the query runs. */
  | { type: 'llm_query'; id: string; request: LLMQueryRequest; origin?: 'call_llm' | 'internal' }
  | { type: 'ensure_session_ready'; id: string }
  | { type: 'set_model'; model: string }
  | { type: 'set_thinking_level'; level: string }
  | { type: 'compact'; id: string; customInstructions?: string }
  | { type: 'rewind_user_message'; id: string; visibleUserMessageId: string }
  | {
      type: 'conversation_rewind_response';
      requestId: string;
      success: boolean;
      result?: ConversationRewindResult;
      errorMessage?: string;
    }
  | PiRuntimeConfigUpdateMessage
  | { type: 'steer'; message: string }
  | {
      type: 'token_update';
      id: string;
      piAuth: { provider: string; credential: PiCredential };
    }
  | { type: 'shutdown' };

type EnrichedAssistantMessageEndEvent = Extract<AgentSessionEvent, { type: 'message_end' }> & {
  sdkTurnAnchor?: string;
  contextWindow?: number;
};

/**
 * Latest state of one model call; replaces earlier ones with the same ID. Sent
 * apart from `message_end`, which is not forwarded for attempts that Pi retries.
 */
export interface PiModelCallEvent {
  type: 'model_call';
  call: ModelCallRecord;
}

export type PiOutboundAgentEvent = AgentSessionEvent | EnrichedAssistantMessageEndEvent | PiModelCallEvent;

export type PiOutboundMessage =
  | { type: 'ready'; sessionId: string | null }
  | { type: 'event'; promptId?: string; event: PiOutboundAgentEvent }
  | { type: 'diagnostic'; record: AgentDiagnostic }
  | { type: 'prompt_result'; id: string; status: 'completed_without_agent' | 'failed' | 'busy' }
  | {
      type: 'pre_tool_use_request';
      requestId: string;
      toolName: string;
      toolCallId?: string;
      input: Record<string, unknown>;
    }
  | {
      type: 'tool_execute_request';
      requestId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | {
      type: 'llm_query_result';
      id: string;
      result: LLMQueryResult | null;
      errorMessage?: string;
      errorCode?: string;
    }
  | { type: 'ensure_session_ready_result'; id: string; sessionId: string | null }
  | {
      type: 'compact_result';
      id: string;
      success: boolean;
      result?: { summary: string; firstKeptEntryId: string; tokensBefore: number };
      errorMessage?: string;
    }
  | {
      type: 'rewind_user_message_result';
      id: string;
      success: boolean;
      editorText?: string;
      errorCode?: ConversationRewindErrorCode;
      errorMessage?: string;
    }
  | {
      type: 'update_runtime_config_result';
      id: string;
      success: boolean;
      updated: boolean;
      errorMessage?: string;
    }
  | { type: 'session_id_update'; sessionId: string }
  | {
      type: 'extension_notification';
      modelFallback?: ModelFallbackNotice;
      message: string;
      level?: 'info' | 'warning' | 'error';
    }
  | {
      type: 'conversation_rewind_request';
      requestId: string;
      request: ConversationRewindRequest;
    }
  | {
      type: 'credential_update';
      provider: string;
      credential: Extract<PiCredential, { type: 'oauth' }>;
    }
  | { type: 'token_update_result'; id: string; success: boolean; errorMessage?: string }
  | { type: 'error'; message: string; code?: string };
