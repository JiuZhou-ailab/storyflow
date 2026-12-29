// input: call_llm arguments, model registry metadata, and attachment paths
// output: Validated runtime-neutral one-shot LLM requests
// pos: Shared call_llm contract and attachment trust boundary

/**
 * LLM Query Protocol (call_llm)
 *
 * Session-scoped tool that enables the main agent to invoke secondary LLM calls
 * for specialized subtasks like summarization, classification, extraction, and analysis.
 *
 * Key features:
 * - Attachment-based file loading (agent passes paths, tool loads content)
 * - Line range support for large files
 * - Predefined output formats + custom JSON Schema prompt instructions
 * - Parallel execution support (multiple calls run simultaneously)
 * - Comprehensive validation with actionable error messages
 *
 * This module is runtime-neutral. SDK-specific tool wrappers live beside their
 * adapters so importing the Pi protocol never loads another agent framework.
 */

import { readFile } from 'fs/promises';
import { existsSync, statSync } from 'fs';
import path from 'node:path';
import { getModelById, MODEL_REGISTRY } from '../config/models.ts';

// ============================================================================
// QUERY INTERFACES (used by agent backends to implement queryFn)
// ============================================================================

/**
 * Request passed to the agent-native queryFn callback.
 * The prompt includes serialized file content (attachments are pre-processed by the tool).
 */
export interface LLMQueryRequest {
  /** Full prompt including serialized file content */
  prompt: string;
  /** Optional system prompt */
  systemPrompt?: string;
  /** Model to use (validated against registry) */
  model?: string;
  /** Max output tokens */
  maxTokens?: number;
  /** Explicit long-form queries default to 16,384 output tokens and a 300s deadline. */
  longOutput?: boolean;
  thinkingLevel?: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  timeoutMs?: number;
  /** Sampling temperature 0-1 */
  temperature?: number;
  /** Structured output JSON schema — backends may handle natively when possible */
  outputSchema?: Record<string, unknown>;
}

/**
 * Result from an agent-native queryFn callback.
 */
export interface LLMQueryResult {
  status?: 'completed' | 'incomplete' | 'failed' | 'cancelled';
  stopReason?: string;
  maxTokens?: number;
  /** Query preference; Pi may clamp or disable thinking for the model and response budget. */
  requestedThinkingLevel?: LLMQueryRequest['thinkingLevel'];
  timeoutMs?: number;
  text: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Non-fatal warning attached to a partially-successful result (e.g. SDK stopped at max_turns). */
  warning?: string;
}

/** Render a failed or incomplete query for both the model and the user. */
export function formatLlmQueryFailure(result: LLMQueryResult): string {
  const status = result.status ?? 'failed';
  const reason = result.warning?.trim() || result.stopReason || 'The model did not return a complete response.';
  const context = [
    result.model ? `model=${result.model}` : undefined,
    result.timeoutMs !== undefined ? `timeout=${result.timeoutMs}ms` : undefined,
  ].filter((value): value is string => Boolean(value));
  const suffix = context.length > 0 ? ` (${context.join(', ')})` : '';
  const partial = result.text.trim() ? `\nPartial output:\n${result.text}` : '';
  return `call_llm ${status}: ${reason}${suffix}${partial}`;
}

/**
 * Unified timeout for secondary LLM calls (call_llm and mini-completion flows).
 * Keep this consistent across backends to avoid model-specific timeout behavior.
 */
export const LLM_QUERY_TIMEOUT_MS = 120000;

// ============================================================================
// CONSTANTS
// ============================================================================

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

// Limits - chosen to balance capability with reasonable resource usage
const MAX_FILE_LINES = 2000;
const MAX_FILE_BYTES = 500_000; // 500KB per text file
export const MAX_ATTACHMENTS = 20;
export const MAX_TOTAL_CONTENT_BYTES = 2_000_000; // 2MB total across all attachments

// ============================================================================
// PREDEFINED OUTPUT FORMATS
// These provide structured output schemas for common use cases
// ============================================================================

export const OUTPUT_FORMATS = {
  summary: {
    type: 'object' as const,
    properties: {
      summary: { type: 'string', description: 'Concise summary' },
      key_points: { type: 'array', items: { type: 'string' }, description: 'Main points' },
      word_count: { type: 'number', description: 'Approximate word count of source' },
    },
    required: ['summary', 'key_points'],
  },
  classification: {
    type: 'object' as const,
    properties: {
      category: { type: 'string', description: 'Primary category' },
      confidence: { type: 'number', description: 'Confidence 0-1' },
      reasoning: { type: 'string', description: 'Why this classification' },
    },
    required: ['category', 'confidence', 'reasoning'],
  },
  extraction: {
    type: 'object' as const,
    properties: {
      items: { type: 'array', items: { type: 'object' }, description: 'Extracted items' },
      count: { type: 'number', description: 'Number of items found' },
    },
    required: ['items', 'count'],
  },
  analysis: {
    type: 'object' as const,
    properties: {
      findings: { type: 'array', items: { type: 'string' }, description: 'Key findings' },
      issues: { type: 'array', items: { type: 'string' }, description: 'Problems found' },
      recommendations: { type: 'array', items: { type: 'string' }, description: 'Suggested actions' },
    },
    required: ['findings'],
  },
  comparison: {
    type: 'object' as const,
    properties: {
      similarities: { type: 'array', items: { type: 'string' } },
      differences: { type: 'array', items: { type: 'string' } },
      verdict: { type: 'string', description: 'Overall comparison result' },
    },
    required: ['similarities', 'differences', 'verdict'],
  },
  validation: {
    type: 'object' as const,
    properties: {
      valid: { type: 'boolean', description: 'Whether input is valid' },
      errors: { type: 'array', items: { type: 'string' }, description: 'Validation errors' },
      warnings: { type: 'array', items: { type: 'string' }, description: 'Warnings' },
    },
    required: ['valid', 'errors', 'warnings'],
  },
};

// ============================================================================
// SHARED PRE-EXECUTION PIPELINE (used by Codex/Copilot PreToolUse intercepts)
// Validates input, processes attachments, resolves schema, builds LLMQueryRequest
// ============================================================================

export interface BuildCallLlmOptions {
  /** Backend name for error messages (e.g., "Codex", "Copilot") */
  backendName: string;
  /** Optional model validation hook — return undefined to reject (falls back to default), or corrected model ID */
  validateModel?: (resolvedModelId: string) => string | undefined;
  /** Session directory for resolving relative attachment paths */
  sessionPath?: string;
}

/**
 * Shared pre-execution pipeline for call_llm PreToolUse intercepts.
 * Validates input, processes attachments, resolves schema, and builds an LLMQueryRequest
 * ready to be passed to the backend's queryLlm().
 *
 * Used by CodexAgent and CopilotAgent to avoid duplicating the same ~80 lines of logic.
 */
export async function buildCallLlmRequest(
  input: Record<string, unknown>,
  options: BuildCallLlmOptions
): Promise<LLMQueryRequest> {
  const prompt = input.prompt as string;
  if (!prompt?.trim()) {
    throw new Error('Prompt is required and cannot be empty.');
  }

  // Process attachments
  const textParts: string[] = [];
  const attachments = input.attachments as Array<string | { path: string; startLine?: number; endLine?: number }> | undefined;

  if (attachments?.length) {
    if (attachments.length > MAX_ATTACHMENTS) {
      throw new Error(`Too many attachments (${attachments.length}, max ${MAX_ATTACHMENTS}).`);
    }

    let totalContentBytes = 0;
    for (let i = 0; i < attachments.length; i++) {
      const result = await processAttachment(attachments[i]!, i, options.sessionPath);
      if (result.type === 'error') {
        throw new Error(result.message);
      }
      if (result.type === 'image') {
        throw new Error(
          `Attachment ${i + 1}: Image attachments are not supported in ${options.backendName} mode. Use text files only.`
        );
      }
      if (result.type === 'text') {
        totalContentBytes += result.bytes;
        if (totalContentBytes > MAX_TOTAL_CONTENT_BYTES) {
          throw new Error(
            `Attachments exceed the ${MAX_TOTAL_CONTENT_BYTES / 1_000_000}MB total content limit. Reduce the files or line ranges.`,
          );
        }
        textParts.push(`<file path="${result.filename}">\n${result.content}\n</file>`);
      }
    }
  }

  textParts.push(prompt);

  // Resolve model against registry, with optional backend-specific validation
  let model = input.model as string | undefined;
  if (model) {
    const modelDef = getModelById(model)
      || MODEL_REGISTRY.find(m => m.shortName.toLowerCase() === model!.toLowerCase())
      || MODEL_REGISTRY.find(m => m.name.toLowerCase() === model!.toLowerCase());
    if (modelDef) {
      model = modelDef.id;
    }

    // Backend-specific model validation (e.g., Codex rejects non-OpenAI models)
    if (options.validateModel) {
      model = options.validateModel(model) ?? undefined;
    }
  }

  // Build system prompt with structured output injection if needed
  let systemPrompt = (input.systemPrompt as string) || '';
  const outputFormat = input.outputFormat as string | undefined;
  const outputSchema = input.outputSchema as Record<string, unknown> | undefined;

  let schema: Record<string, unknown> | null = null;
  if (outputSchema) {
    schema = outputSchema;
  } else if (outputFormat && OUTPUT_FORMATS[outputFormat as keyof typeof OUTPUT_FORMATS]) {
    schema = OUTPUT_FORMATS[outputFormat as keyof typeof OUTPUT_FORMATS];
  }

  if (schema) {
    const schemaJson = JSON.stringify(schema, null, 2);
    systemPrompt += `${systemPrompt ? '\n\n' : ''}You MUST respond with valid JSON matching this schema:\n${schemaJson}\n\nRespond with ONLY the JSON object, no other text or markdown formatting.`;
  }

  return {
    prompt: textParts.join('\n\n'),
    systemPrompt: systemPrompt || undefined,
    model,
    longOutput: input.longOutput as boolean | undefined,
    thinkingLevel: input.thinkingLevel as LLMQueryRequest['thinkingLevel'],
    timeoutMs: input.timeoutMs as number | undefined,
    maxTokens: input.maxTokens as number | undefined,
    temperature: input.temperature as number | undefined,
    outputSchema: schema ?? undefined,
  };
}

// ============================================================================
// HELPER: SUMMARIZE FILE SECTION
// Analyzes a section of a file to provide hints about its content
// Used in error messages when files are too large
// ============================================================================

function summarizeSection(lines: string[], start: number, end: number): string {
  const section = lines.slice(start, Math.min(end, lines.length));
  if (section.length === 0) return '(empty)';

  // Pattern matching to identify content types in this section
  const patterns = {
    imports: /^(import|from|require|use)\b/,
    exports: /^export\b/,
    functions: /^(async\s+)?(function|const\s+\w+\s*=.*=>|def\s+|fn\s+)/,
    classes: /^(class|struct|interface|type)\s+/,
    tests: /^(describe|it|test|def test_)\b/,
    comments: /^(\/\/|\/\*|#|"""|''')/,
    config: /^[\s]*["']?\w+["']?\s*[:=]/,
  };

  const found: string[] = [];
  for (const [name, pattern] of Object.entries(patterns)) {
    if (section.some(l => pattern.test(l.trim()))) {
      found.push(name);
    }
  }

  return found.length ? found.join(', ') : 'code/text';
}

// ============================================================================
// HELPER: ESCAPE XML SPECIAL CHARACTERS
// Prevents issues when filenames are embedded in XML-like tags
// ============================================================================

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Check both path syntaxes. Agent requests can be produced on a different
 * platform from the host that executes them, so node:path's platform default
 * alone is not sufficient for a Windows drive or UNC path.
 */
function isAbsoluteAttachmentPath(filePath: string): boolean {
  return path.isAbsolute(filePath) || path.win32.isAbsolute(filePath);
}

function attachmentBasename(filePath: string): string {
  // Windows paths use backslashes even when they are received by a POSIX host.
  return filePath.replaceAll('\\', '/').split('/').pop() || filePath;
}

// ============================================================================
// HELPER: CHECK IF CONTENT APPEARS TO BE BINARY
// Binary files often contain null bytes - check first chunk
// ============================================================================

function isBinaryContent(content: string): boolean {
  // Check first 8KB for null bytes (common indicator of binary data)
  const checkLength = Math.min(content.length, 8192);
  for (let i = 0; i < checkLength; i++) {
    if (content.charCodeAt(i) === 0) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// HELPER: VALIDATE AND PROCESS ATTACHMENT
// Handles file/image loading with validation and error reporting
// ============================================================================

interface AttachmentInput {
  path: string;
  startLine?: number;
  endLine?: number;
}

type AttachmentResult =
  | { type: 'text'; content: string; filename: string; bytes: number }
  | { type: 'image'; base64: string; mediaType: string }
  | { type: 'error'; message: string };

export async function processAttachment(
  input: string | AttachmentInput,
  index: number,
  basePath?: string,
): Promise<AttachmentResult> {
  // Normalize input to AttachmentInput format
  const attachment: AttachmentInput = typeof input === 'string'
    ? { path: input }
    : input;

  let { path: filePath, startLine, endLine } = attachment;

  if (!filePath || typeof filePath !== 'string') {
    return { type: 'error', message: `Attachment ${index + 1}: Invalid path (got ${typeof filePath})` };
  }

  // Resolve relative paths against basePath (session directory)
  if (basePath && filePath && !isAbsoluteAttachmentPath(filePath) && !filePath.startsWith('~')) {
    filePath = path.resolve(basePath, filePath);
  }
  const filename = attachmentBasename(filePath);
  const safeFilename = escapeXml(filename); // Escape for use in XML-like tags

  // --- Validate path exists and is a file ---
  if (!existsSync(filePath)) {
    return { type: 'error', message: `Attachment ${index + 1}: File not found: ${filePath}` };
  }

  // --- Get file stats with error handling for permission issues and broken symlinks ---
  let stats;
  try {
    stats = statSync(filePath);
  } catch (err) {
    if (err instanceof Error) {
      if (err.message.includes('EACCES') || err.message.includes('permission')) {
        return { type: 'error', message: `Attachment ${index + 1}: Permission denied reading "${safeFilename}". Check file permissions.` };
      }
      if (err.message.includes('ENOENT') || err.message.includes('ELOOP')) {
        return { type: 'error', message: `Attachment ${index + 1}: Broken symlink or file moved: ${filePath}` };
      }
      return { type: 'error', message: `Attachment ${index + 1}: Cannot access "${safeFilename}": ${err.message}` };
    }
    return { type: 'error', message: `Attachment ${index + 1}: Cannot access "${safeFilename}"` };
  }

  if (stats.isDirectory()) {
    return { type: 'error', message: `Attachment ${index + 1}: "${safeFilename}" is a directory, not a file. Use Glob to find files in directories.` };
  }

  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const isImage = IMAGE_EXTENSIONS.includes(ext);

  // --- Validate line range params ---
  if ((startLine !== undefined || endLine !== undefined) && isImage) {
    return { type: 'error', message: `Attachment ${index + 1}: Line ranges not supported for images. Remove startLine/endLine.` };
  }

  if (startLine !== undefined && (typeof startLine !== 'number' || startLine < 1 || !Number.isInteger(startLine))) {
    return { type: 'error', message: `Attachment ${index + 1}: startLine must be a positive integer (got ${startLine})` };
  }

  if (endLine !== undefined && (typeof endLine !== 'number' || endLine < 1 || !Number.isInteger(endLine))) {
    return { type: 'error', message: `Attachment ${index + 1}: endLine must be a positive integer (got ${endLine})` };
  }

  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    return { type: 'error', message: `Attachment ${index + 1}: startLine (${startLine}) cannot be greater than endLine (${endLine})` };
  }

  // --- Validate line range size isn't too large ---
  if (startLine !== undefined && endLine !== undefined) {
    const rangeSize = endLine - startLine + 1;
    if (rangeSize > MAX_FILE_LINES) {
      return { type: 'error', message: `Attachment ${index + 1}: Line range too large (${rangeSize} lines, max ${MAX_FILE_LINES}). Reduce the range or split into multiple calls.` };
    }
  }

  // --- Process image ---
  if (isImage) {
    const maxImageBytes = 5_000_000; // 5MB
    if (stats.size > maxImageBytes) {
      const sizeMB = (stats.size / 1_000_000).toFixed(1);
      return { type: 'error', message: `Attachment ${index + 1}: Image too large (${sizeMB}MB, max ${maxImageBytes / 1_000_000}MB): ${safeFilename}` };
    }

    try {
      const imageData = await readFile(filePath);
      const base64 = imageData.toString('base64');
      const mediaType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
      return { type: 'image', base64, mediaType };
    } catch (err) {
      return { type: 'error', message: `Attachment ${index + 1}: Failed to read image "${safeFilename}": ${err instanceof Error ? err.message : err}` };
    }
  }

  // --- Process text file ---

  // Pre-read size check: fail fast for huge files without loading them
  // Note: This is a byte count check, not line count - we still need to read to count lines
  if (stats.size > MAX_FILE_BYTES && startLine === undefined && endLine === undefined) {
    const sizeKB = Math.round(stats.size / 1024);
    return {
      type: 'error',
      message: `Attachment ${index + 1}: File too large (${sizeKB}KB, max ${MAX_FILE_BYTES / 1000}KB).

Use a line range to select a portion:
  { path: "${filePath}", startLine: 1, endLine: 500 }

Tip: Try reading a smaller section first to understand the file structure.`,
    };
  }

  try {
    const content = await readFile(filePath, 'utf-8');

    // Check for binary content (null bytes indicate binary)
    if (isBinaryContent(content)) {
      return { type: 'error', message: `Attachment ${index + 1}: "${safeFilename}" appears to be a binary file, not text. Only text files and images (png, jpg, gif, webp) are supported.` };
    }

    // Check for empty or whitespace-only files
    if (content.trim().length === 0) {
      return { type: 'error', message: `Attachment ${index + 1}: "${safeFilename}" is empty or contains only whitespace. Nothing to process.` };
    }

    const lines = content.split('\n');
    const totalLines = lines.length;

    // If line range specified, extract it
    if (startLine !== undefined || endLine !== undefined) {
      const start = (startLine || 1) - 1;
      const end = endLine || lines.length;

      if (start >= lines.length) {
        return { type: 'error', message: `Attachment ${index + 1}: startLine (${startLine}) exceeds file length (${totalLines} lines)` };
      }

      const slice = lines.slice(start, end);
      const rangeNote = `[Lines ${start + 1}-${Math.min(end, totalLines)} of ${totalLines}]`;
      const sliceContent = slice.join('\n');
      return { type: 'text', content: `${rangeNote}\n${sliceContent}`, filename: safeFilename, bytes: Buffer.byteLength(sliceContent, 'utf-8') };
    }

    // Check size limits for files without explicit range (line count check)
    if (lines.length > MAX_FILE_LINES) {
      const sizeInfo = `${totalLines} lines, ${Math.round(content.length / 1024)}KB`;

      // Build helpful section breakdown to guide line range selection
      const sections: string[] = [];
      const chunkSize = Math.ceil(totalLines / 4);
      for (let i = 0; i < 4 && i * chunkSize < totalLines; i++) {
        const start = i * chunkSize;
        const end = Math.min((i + 1) * chunkSize, totalLines);
        const summary = summarizeSection(lines, start, end);
        sections.push(`  Lines ${start + 1}-${end}: ${summary}`);
      }

      return {
        type: 'error',
        message: `Attachment ${index + 1}: File too large (${sizeInfo}, max ${MAX_FILE_LINES} lines).

Use a line range to select a portion:
  { path: "${filePath}", startLine: 1, endLine: 500 }

File structure (${totalLines} lines total):
${sections.join('\n')}`,
      };
    }

    return { type: 'text', content, filename: safeFilename, bytes: Buffer.byteLength(content, 'utf-8') };
  } catch (err) {
    // Handle read errors (permission issues, etc.)
    if (err instanceof Error) {
      if (err.message.includes('EACCES') || err.message.includes('permission')) {
        return { type: 'error', message: `Attachment ${index + 1}: Permission denied reading "${safeFilename}". Check file permissions.` };
      }
      return { type: 'error', message: `Attachment ${index + 1}: Failed to read file "${safeFilename}": ${err.message}` };
    }
    return { type: 'error', message: `Attachment ${index + 1}: Failed to read file "${safeFilename}"` };
  }
}
