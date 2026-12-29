// input: Unknown Pi tool-result details crossing the agent-server event boundary
// output: Canonical Subagent Run result and progress types with validated parsers
// pos: Shared contract between the Pi subagent Extension and Craft event projection

import type { SubagentProgress } from '@craft-agent/core/types';

export const PI_SUBAGENT_DETAILS_KIND = 'storyflow-subagent' as const;

export interface PiSubagentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  modelCalls?: number;
}

export interface PiSubagentTaskResult {
  task: string;
  capability: 'read_only' | 'workspace_write';
  status: 'completed' | 'incomplete' | 'failed' | 'cancelled';
  /** Pi stop reason, or a PiSubagentTimeoutReason when Storyflow stopped the run. */
  stopReason?: string;
  output: string;
  usage: PiSubagentUsage;
}

export type PiSubagentTimeoutReason = 'idle_timeout' | 'total_timeout';

export interface PiSubagentDetails {
  kind: typeof PI_SUBAGENT_DETAILS_KIND;
  result?: PiSubagentTaskResult;
  isError?: boolean;
  usage: PiSubagentUsage;
}

/** Details of a partial tool result sent through Pi's onUpdate while the run is active. */
export interface PiSubagentProgressDetails {
  kind: typeof PI_SUBAGENT_DETAILS_KIND;
  progress: SubagentProgress;
}

export function isPiSubagentDetails(
  value: unknown,
): value is { kind: typeof PI_SUBAGENT_DETAILS_KIND; usage?: unknown } {
  return !!value
    && typeof value === 'object'
    && (value as { kind?: unknown }).kind === PI_SUBAGENT_DETAILS_KIND;
}

export function parsePiSubagentUsage(value: unknown): PiSubagentUsage | null {
  if (!isPiSubagentDetails(value)) return null;
  const usage = value.usage;
  if (!usage || typeof usage !== 'object') return null;

  const typed = usage as Partial<Record<keyof PiSubagentUsage, unknown>>;
  const fields: Array<keyof PiSubagentUsage> = [
    'input',
    'output',
    'cacheRead',
    'cacheWrite',
    'cost',
  ];
  if (!fields.every(field => (
    typeof typed[field] === 'number'
    && Number.isFinite(typed[field])
    && typed[field] >= 0
  ))) return null;

  if (
    typed.modelCalls !== undefined
    && (
      typeof typed.modelCalls !== 'number'
      || !Number.isInteger(typed.modelCalls)
      || typed.modelCalls < 0
    )
  ) return null;

  return typed as PiSubagentUsage;
}

export function parsePiSubagentProgress(value: unknown): SubagentProgress | null {
  if (!isPiSubagentDetails(value)) return null;
  const progress = (value as { progress?: unknown }).progress;
  if (!progress || typeof progress !== 'object') return null;

  const { step, currentTool, filesWritten, startedAt } = progress as Partial<Record<keyof SubagentProgress, unknown>>;
  if (typeof step !== 'number' || !Number.isInteger(step) || step < 1) return null;
  if (typeof filesWritten !== 'number' || !Number.isInteger(filesWritten) || filesWritten < 0) return null;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
  if (currentTool !== undefined && typeof currentTool !== 'string') return null;

  return { step, filesWritten, startedAt, ...(currentTool ? { currentTool } : {}) };
}
