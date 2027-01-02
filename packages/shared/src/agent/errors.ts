// input: Provider/runtime failures plus optional provider context
// output: Stable typed errors with safe user-facing recovery actions
// pos: Shared error-classification boundary between agent runtimes and the UI

/**
 * Typed errors for better error handling and user-friendly messages.
 *
 * These error types map HTTP status codes and error patterns to
 * actionable error information that can be displayed to users.
 *
 * The `ErrorCode` union is owned by `@craft-agent/core` so the wire
 * format (which crosses package boundaries) stays in one place; this
 * file owns the user-facing text and recovery actions for each code.
 */

import type { ErrorCode } from '@craft-agent/core/types';
import { getProviderMetadata } from '../config/provider-metadata.ts';
import { setupI18n } from '../i18n/index.ts';

export type { ErrorCode };

/** Provider info attached to errors for user-facing context */
export interface ProviderInfo {
  name: string;
  statusPageUrl?: string;
  dashboardUrl?: string;
}

export interface RecoveryAction {
  /** Keyboard shortcut (single letter) */
  key: string;
  /** Description of the action */
  label: string;
  /** Slash command to execute (e.g., '/settings') */
  command?: string;
  /** Custom action type for special handling */
  action?: 'retry' | 'settings' | 'wallet' | 'reauth' | 'open_url' | 'reconnect_source';
  /** URL to open (for 'open_url' action) */
  url?: string;
  /** Source slug (for 'reconnect_source' action) */
  sourceSlug?: string;
}

export interface AgentError {
  /** Error code for programmatic handling */
  code: ErrorCode;
  /** User-friendly title */
  title: string;
  /** Detailed message explaining what went wrong */
  message: string;
  /** Suggested recovery actions */
  actions: RecoveryAction[];
  /** Whether auto-retry is possible */
  canRetry: boolean;
  /** Retry delay in ms (if canRetry is true) */
  retryDelayMs?: number;
  /** Original error message for debugging */
  originalError?: string;
  /** Diagnostic check results for debugging */
  details?: string[];
  /** Provider info for user-facing context */
  providerInfo?: ProviderInfo;
}

/**
 * Error definitions with user-friendly messages and recovery actions
 */
const ERROR_DEFINITIONS: Record<ErrorCode, Omit<AgentError, 'code' | 'originalError' | 'details'>> = {
  invalid_api_key: {
    title: 'Invalid API Key',
    message: 'Your API key was rejected. It may be invalid or expired.',
    actions: [
      { key: 's', label: 'Update API key', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  invalid_credentials: {
    title: 'Invalid Credentials',
    message: 'Your API key or OAuth token is missing or invalid.',
    actions: [
      { key: 's', label: 'Update credentials', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  // response_too_large is set by the UI tool-result handler; parseError
  // never produces it, but the union requires a definition entry.
  response_too_large: {
    title: 'Response Too Large',
    message: 'The tool response was too large to display inline. The full output has been saved to disk.',
    actions: [],
    canRetry: false,
  },
  expired_oauth_token: {
    title: 'Session Expired',
    message: 'Your session has expired. Please try signing in again.',
    actions: [
      { key: 'r', label: 'Re-authenticate', action: 'reauth' },
      { key: 's', label: 'Switch API setup', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  token_expired: {
    title: 'Workspace Session Expired',
    message: 'Your workspace authentication has expired. Please re-authenticate the workspace.',
    actions: [
      { key: 'w', label: 'Open workspace menu', command: '/workspace' },
    ],
    canRetry: false,
  },
  rate_limited: {
    title: 'Rate Limited',
    message: 'Rate limit reached. Will auto-retry shortly.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
    retryDelayMs: 5000,
  },
  service_error: {
    title: 'Service Error',
    message: 'The AI service is temporarily unavailable. This usually resolves on its own.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
    retryDelayMs: 2000,
  },
  service_unavailable: {
    title: 'Service Unavailable',
    message: 'The AI service is experiencing issues. All credentials appear valid. Try again in a moment.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
    retryDelayMs: 2000,
  },
  network_error: {
    title: 'Connection Error',
    message: 'Could not reach the AI service. Check your internet connection or VPN settings.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
    retryDelayMs: 1000,
  },
  proxy_error: {
    title: 'Network Proxy Error',
    message: 'A proxy, firewall, or captive portal intercepted the API request and returned an HTML page instead of the expected response.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
      { key: 's', label: 'Check proxy settings', command: '/settings', action: 'settings' },
    ],
    canRetry: true,
    retryDelayMs: 2000,
  },
  mcp_auth_required: {
    title: 'Workspace Authentication Required',
    message: 'Your workspace connection needs to be re-authenticated.',
    actions: [
      { key: 'w', label: 'Open workspace menu', command: '/workspace' },
    ],
    canRetry: false,
  },
  mcp_unreachable: {
    title: 'MCP Server Unreachable',
    message: 'Cannot connect to the Craft MCP server. Check your network connection.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
    retryDelayMs: 2000,
  },
  billing_error: {
    title: 'Payment Required',
    message: 'Your account has a billing issue. Check your provider account status.',
    actions: [
      { key: 's', label: 'Update credentials', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  model_no_tool_support: {
    title: 'Model Does Not Support Tools',
    message: 'The selected model does not support tool/function calling, which is required for Craft Agent. Please choose a model with tool support (e.g., Claude, GPT-4, Gemini).',
    actions: [
      { key: 's', label: 'Change model', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  invalid_model: {
    title: 'Invalid Model',
    message: 'The selected model was not found. Please check your model configuration in settings.',
    actions: [
      { key: 's', label: 'Change model', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  data_policy_error: {
    title: 'Data Policy Restriction',
    message: 'OpenRouter blocked this request due to your data policy settings. Configure your privacy settings at openrouter.ai/settings/privacy to allow this model.',
    actions: [
      { key: 's', label: 'Open Settings', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  content_filtered: {
    title: 'Content Filtered',
    message: 'The AI provider stopped this response because its safety filter flagged the generated content. Revise the request or steer the response away from explicit or highly sensitive details, then try again.',
    actions: [
      { key: 's', label: 'Change model or settings', command: '/settings', action: 'settings' },
    ],
    canRetry: false,
  },
  invalid_request: {
    title: 'Invalid Request',
    message: 'The API rejected this request.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
  },
  image_too_large: {
    title: 'Image Too Large',
    message: 'The image exceeds API limits (max 8000px or 5MB). Please resize or use a smaller image.',
    actions: [],
    canRetry: false,
  },
  provider_error: {
    title: 'AI Provider Error',
    message: 'The AI provider is experiencing issues. This usually resolves on its own — retry in a moment.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
    retryDelayMs: 5000,
  },
  queued_message_replay_failed: {
    title: 'Queued message could not be sent',
    message: 'A message you sent while the agent was running could not be re-sent automatically. Tap retry to send it now.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
  },
  sdk_cwd_missing: {
    title: 'Branch source unavailable on this machine',
    message:
      "The folder this branched session was forked from doesn't exist on this machine. " +
      'This typically happens after importing a session from another workspace. ' +
      'Retrying will start a fresh fork from a summary of the parent conversation.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
    retryDelayMs: 1000,
  },
  unknown_error: {
    title: 'Error',
    message: 'Something went wrong. If this persists, check the provider status page or retry.',
    actions: [
      { key: 'r', label: 'Retry', action: 'retry' },
    ],
    canRetry: true,
  },
};

/**
 * Extract all error messages from an error object, including nested causes.
 */
function extractErrorMessages(error: unknown): string {
  const messages: string[] = [];

  if (error instanceof Error) {
    messages.push(error.message);

    // Check for nested cause (ES2022 Error.cause)
    if ('cause' in error && error.cause) {
      messages.push(extractErrorMessages(error.cause));
    }

    // Check for stdout/stderr (common in subprocess errors)
    const anyError = error as unknown as Record<string, unknown>;
    if (typeof anyError.stdout === 'string') messages.push(anyError.stdout);
    if (typeof anyError.stderr === 'string') messages.push(anyError.stderr);
    if (typeof anyError.output === 'string') messages.push(anyError.output);
  } else {
    messages.push(String(error));
  }

  return messages.join(' ');
}

const HTML_DOC_HINTS = ['<html', '<!doctype html', '<head', '<body', '<title', '<h1'] as const;
const HTML_STATUS_PATTERN = /\b(400|401|403|407|408|409|429|500|502|503|504)\b/;

function looksLikeHtmlPayload(textLower: string): boolean {
  if (textLower.includes('<!doctype html') || textLower.includes('<html')) {
    return true;
  }

  let hintCount = 0;
  for (const hint of HTML_DOC_HINTS) {
    if (textLower.includes(hint)) hintCount++;
  }

  return hintCount >= 3;
}

function isExplicitProxyInterception(textLower: string): boolean {
  return textLower.includes('network proxy')
    || textLower.includes('proxy authentication required')
    || (looksLikeHtmlPayload(textLower) && /\b407\b/.test(textLower));
}

function buildProxyErrorMessage(errorMessage: string, fullErrorText: string): string {
  const lowerErrorMessage = errorMessage.toLowerCase();
  if (!looksLikeHtmlPayload(lowerErrorMessage)) {
    // Interceptor-produced proxy messages are already user-safe and actionable.
    return errorMessage;
  }

  const details: string[] = [];
  const statusMatch = fullErrorText.match(HTML_STATUS_PATTERN);
  if (statusMatch?.[1]) {
    details.push(`HTTP ${statusMatch[1]}`);
  }
  if (fullErrorText.toLowerCase().includes('cloudflare')) {
    details.push('Cloudflare');
  }

  const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  return `Received an unexpected HTML error page${suffix} instead of a JSON API response. This is usually caused by a proxy, firewall, or captive portal intercepting the request. Check your proxy settings in Settings > Network.`;
}

function isAnthropicMessageStopStreamError(textLower: string): boolean {
  return textLower.includes('anthropic stream ended before message_stop');
}

/**
 * Parse an error and return a typed AgentError with user-friendly info
 */
export function parseError(
  error: unknown,
  providerContext?: { providerType?: string; piAuthProvider?: string },
): AgentError {
  // Extract all error messages including nested causes and subprocess output
  const fullErrorText = extractErrorMessages(error);
  const errorMessage = error instanceof Error ? error.message : String(error);
  const lowerMessage = fullErrorText.toLowerCase();
  const hasStructuredUpstream400 = /["']upstream_status["']\s*:\s*400/.test(fullErrorText) &&
    (lowerMessage.includes('invalid_request_error') || lowerMessage.includes('request_body_invalid'));
  const isProviderHttp400 = /\b(?:http(?:\s+status)?\s*)?400\b/.test(lowerMessage) &&
    (lowerMessage.includes('api error') || lowerMessage.includes('bad request') || lowerMessage.includes('provider returned') || hasStructuredUpstream400) &&
    !lowerMessage.includes('image exceeds');
  const hasExplicitAuthExpiry =
    lowerMessage.includes('token is expired') ||
    lowerMessage.includes('token expired') ||
    lowerMessage.includes('token has expired') ||
    lowerMessage.includes('session expired') ||
    (lowerMessage.includes('oauth') && lowerMessage.includes('expired'));

  // Detect error type from message/status
  let code: ErrorCode = 'unknown_error';

  // Only the gateway code confirms that automatic retries stopped. Older
  // gateways can still return retryable 524 or 504 errors without this code.
  const responseTimeout = /\\?"code\\?"\s*:\s*\\?"upstream_response_timeout\\?"/.test(fullErrorText);
  if (responseTimeout) {
    code = 'service_error';
  // Pi already attempted its one encrypted-reasoning recovery; resending this history cannot succeed.
  } else if (lowerMessage.includes('invalid_encrypted_content')) {
    code = 'invalid_request';
  // Check for OpenRouter data policy errors first (these contain "no endpoints" which could confuse other checks)
  } else if (lowerMessage.includes('data policy') || lowerMessage.includes('privacy')) {
    code = 'data_policy_error';
  // Check for model-specific errors (OpenRouter, etc.)
  // Tool support errors must be checked BEFORE model errors since tool errors often contain "model"
  } else if (
    lowerMessage.includes('content_filtered') ||
    lowerMessage.includes('content_filter') ||
    lowerMessage.includes('finish_reason: content_filtered') ||
    lowerMessage.includes('finish reason: content_filtered') ||
    lowerMessage.includes('filtered due to content') ||
    lowerMessage.includes('filtered by safety') ||
    lowerMessage.includes('safety filter')
  ) {
    code = 'content_filtered';
  } else if (
    lowerMessage.includes('no endpoints found that support tool use') ||
    lowerMessage.includes('does not support tool') ||
    lowerMessage.includes('tool_use is not supported') ||
    lowerMessage.includes('function calling not available') ||
    lowerMessage.includes('tools are not supported') ||
    lowerMessage.includes('doesn\'t support tool') ||
    lowerMessage.includes('tool use is not supported') ||
    (lowerMessage.includes('invalid_request_error') && lowerMessage.includes('tool')) ||
    // Generic pattern: "tool" + "not" + "support" anywhere in message
    (lowerMessage.includes('tool') && lowerMessage.includes('not') && lowerMessage.includes('support'))
  ) {
    code = 'model_no_tool_support';
  // Explicit proxy evidence must win before generic status-code classification.
  } else if (isExplicitProxyInterception(lowerMessage)) {
    code = 'proxy_error';
  // HTML alone cannot identify where interception happened. Managed gateways,
  // load balancers, and providers can all return HTML error pages.
  } else if (looksLikeHtmlPayload(lowerMessage) || lowerMessage.includes('upstream_html_response') || lowerMessage.includes('upstream_origin_error')) {
    code = 'service_error';
  // Check for specific HTTP status codes or patterns
  } else if (
    lowerMessage.includes('402') ||
    lowerMessage.includes('payment required') ||
    lowerMessage.includes('wallet_jumeng_unbound') ||
    lowerMessage.includes('wallet_jumeng_insufficient_balance') ||
    lowerMessage.includes('wallet_payment_collecting') ||
    lowerMessage.includes('wallet_payment_due')
  ) {
    code = 'billing_error';
  } else if (lowerMessage.includes('managed_access_denied')) {
    code = 'service_error';
  } else if (lowerMessage.includes('upstream_auth_failed')) {
    code = 'service_error';
  } else if (lowerMessage.includes('convert_request_failed')) {
    code = 'invalid_request';
  } else if (
    lowerMessage.includes('401') ||
    lowerMessage.includes('unauthorized') ||
    lowerMessage.includes('api key') ||
    lowerMessage.includes('invalid x-api-key') ||
    lowerMessage.includes('authentication') ||
    lowerMessage.includes('invalid model access token') ||
    lowerMessage.includes('model_access_token_invalid') ||
    hasExplicitAuthExpiry
  ) {
    code = hasExplicitAuthExpiry ? 'expired_oauth_token' : 'invalid_api_key';
  } else if (
    lowerMessage.includes('image') &&
    (lowerMessage.includes('dimension') || lowerMessage.includes('8000') || lowerMessage.includes('5mb')) &&
    (lowerMessage.includes('exceed') || lowerMessage.includes('too large'))
  ) {
    code = 'image_too_large';
  } else if (isProviderHttp400) {
    code = 'invalid_request';
  } else if (lowerMessage.includes('is not a valid model') || lowerMessage.includes('model not found') || lowerMessage.includes('invalid model') || lowerMessage.includes('model identifier is invalid')) {
    code = 'invalid_model';
  } else if (lowerMessage.includes('429') || lowerMessage.includes('rate limit') || lowerMessage.includes('too many requests')) {
    code = 'rate_limited';
  } else if (isAnthropicMessageStopStreamError(lowerMessage)) {
    code = 'provider_error';
  } else if (lowerMessage.includes('500') || lowerMessage.includes('502') || lowerMessage.includes('503') || lowerMessage.includes('504') || lowerMessage.includes('520') || lowerMessage.includes('524') || lowerMessage.includes('525') || lowerMessage.includes('internal server error') || lowerMessage.includes('service unavailable') || lowerMessage.includes('overloaded') || lowerMessage.includes('wallet_unavailable')) {
    code = 'service_error';
  } else if (lowerMessage.includes('network') || lowerMessage.includes('econnrefused') || lowerMessage.includes('enotfound') || lowerMessage.includes('fetch failed') || lowerMessage.includes('connection')) {
    code = 'network_error';
  } else if (lowerMessage.includes('mcp') && (lowerMessage.includes('auth') || lowerMessage.includes('401'))) {
    code = 'mcp_auth_required';
  } else if (lowerMessage.includes('exited with code') || lowerMessage.includes('process exited')) {
    // SDK subprocess crashed - likely auth/setup issue
    // Check if the error contains more specific info
    if (lowerMessage.includes('api') || lowerMessage.includes('key') || lowerMessage.includes('credential')) {
      code = 'invalid_api_key';
    } else {
      code = 'service_error';
    }
  }

  // ErrorCode is a finite union and ERROR_DEFINITIONS covers every member,
  // so the lookup is exhaustive — non-null assert to satisfy the
  // noUncheckedIndexedAccess compiler option after the cross-module import.
  const definition = ERROR_DEFINITIONS[code]!;

  // Resolve provider info from context
  const providerInfo = providerContext
    ? getProviderMetadata(
        providerContext.providerType ?? 'anthropic',
        providerContext.piAuthProvider,
      ) ?? undefined
    : undefined;

  if (responseTimeout) {
    const i18n = setupI18n();
    return {
      code,
      title: i18n.t('errors.modelResponseTimeoutTitle'),
      message: i18n.t('errors.modelResponseTimeout'),
      actions: [{ key: 'r', label: i18n.t('common.retry'), action: 'retry' }],
      canRetry: false,
      originalError: errorMessage,
      providerInfo,
    };
  }

  // For proxy_error, prefer safe user-facing text over raw HTML payloads.
  if (code === 'proxy_error') {
    return {
      code,
      ...definition,
      message: buildProxyErrorMessage(errorMessage, fullErrorText),
      originalError: errorMessage,
      providerInfo,
    };
  }

  if (code === 'provider_error' && isAnthropicMessageStopStreamError(lowerMessage)) {
    return {
      code,
      ...definition,
      title: 'Stream Interrupted',
      message: 'The AI provider stream ended before the final stop event. This is usually transient; retry the message.',
      originalError: errorMessage,
      providerInfo,
    };
  }

  if (code === 'invalid_request' && lowerMessage.includes('invalid_encrypted_content')) {
    const i18n = setupI18n();
    return {
      code,
      ...definition,
      title: i18n.t('errors.encryptedReasoningInvalidTitle'),
      message: i18n.t('errors.encryptedReasoningInvalid'),
      actions: [
        { key: 's', label: 'Change model or settings', command: '/settings', action: 'settings' },
      ],
      canRetry: false,
      originalError: errorMessage,
      providerInfo,
    };
  }

  if (code === 'invalid_request' && isProviderHttp400) {
    const i18n = setupI18n();
    return {
      code,
      ...definition,
      title: i18n.t('errors.providerRequestRejectedTitle'),
      message: i18n.t('errors.providerRequestRejected'),
      actions: [{ key: 'r', label: i18n.t('common.retry'), action: 'retry' }],
      canRetry: true,
      originalError: errorMessage,
      details: [errorMessage],
      providerInfo,
    };
  }

  if (code === 'invalid_request' && lowerMessage.includes('convert_request_failed')) {
    return {
      code,
      ...definition,
      title: 'Model Protocol Unsupported',
      message: 'The selected model cannot handle this request through the connection’s API protocol. Choose a compatible model or update the connection protocol.',
      actions: [
        { key: 's', label: 'Change model or settings', command: '/settings', action: 'settings' },
      ],
      canRetry: false,
      originalError: errorMessage,
      providerInfo,
    };
  }

  // For model_no_tool_support errors, try to extract the model name for a more helpful message
  if (code === 'model_no_tool_support') {
    // Try to extract model name from various error message formats
    // Common patterns: "model: xxx", "model 'xxx'", "model \"xxx\"", "model xxx does not"
    const modelMatch = fullErrorText.match(/model[:\s]+["']?([a-zA-Z0-9\-_/:.]+)["']?/i) ||
                       fullErrorText.match(/["']([a-zA-Z0-9\-_/:.]+)["']\s+does not support/i);
    if (modelMatch?.[1]) {
      return {
        code,
        ...definition,
        message: `Model "${modelMatch[1]}" does not support tool/function calling, which is required for Craft Agent. Please choose a different model with tool support in Settings.`,
        originalError: errorMessage,
        providerInfo,
      };
    }
  }

  return {
    code,
    ...definition,
    originalError: errorMessage,
    providerInfo,
  };
}

/**
 * Parse SDK error text and return a typed AgentError if detected.
 *
 * The SDK emits errors in two distinctive formats:
 * 1. "Error title · Action hint" - using middle dot (·, U+00B7) separator
 *    e.g., "Invalid API key · Fix external API key"
 * 2. "API Error: {status} {json}" - raw API error dump
 *    e.g., "API Error: 402 {"error":{"code":402,"message":"Payment required"}}"
 *
 * Returns null if text is not an SDK error.
 */
export function parseSDKErrorText(text: string): AgentError | null {
  const trimmed = text.trim();
  const isSingleLine = !trimmed.includes('\n');
  const isShortMessage = trimmed.length < 200;

  // Format 1: Raw API error (e.g., "API Error: 402 {...}")
  // Extract status code and use it to determine error type
  if (trimmed.startsWith('API Error:') && isSingleLine) {
    const statusMatch = trimmed.match(/API Error:\s*(\d{3})/);
    if (statusMatch) {
      const statusCode = parseInt(statusMatch[1]!, 10);
      // Create error message with status code for parseError to detect
      return parseError(new Error(`${statusCode} ${trimmed}`));
    }
    // Fallback: just use the raw message
    return parseError(new Error(trimmed));
  }

  // Format 2: Middle dot separator (e.g., "Invalid API key · Fix external API key")
  if (trimmed.includes(' · ') && isShortMessage && isSingleLine) {
    // The text before · is the error title, use it for parsing
    return parseError(new Error(trimmed));
  }

  return null;
}

