// input: Child AgentSession events for one Subagent Run
// output: Deduplicated progress snapshots, one idle or total timeout, and its model-visible explanation
// pos: Observes a run; session disposal, cancellation, and result status stay in subagent-tool.ts

import { isAbsolute, relative, resolve } from 'node:path';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { SubagentProgress } from '@craft-agent/core/types';
import type { PiSubagentTimeoutReason } from '../../shared/src/agent/backend/pi/subagent-contract.ts';

export const SUBAGENT_IDLE_TIMEOUT_MS = 10 * 60_000;
export const SUBAGENT_TOTAL_TIMEOUT_MS = 45 * 60_000;
const MAX_LISTED_FILES = 20;

export interface SubagentTimeout {
  reason: PiSubagentTimeoutReason;
  elapsedMs: number;
  step: number;
  /** Tools that had not finished when the limit was reached. Their effects are unknown. */
  runningTools: string[];
}

export interface SubagentRunMonitor {
  observe(event: AgentSessionEvent): void;
  /** Resolves when a limit is reached. Never settles otherwise. */
  readonly timedOut: Promise<SubagentTimeout>;
  /** Absolute paths changed by successful write/edit calls. */
  readonly filesWritten: ReadonlySet<string>;
  stop(): void;
}

export function createSubagentRunMonitor(options: {
  cwd: string;
  onProgress(progress: SubagentProgress): void;
}): SubagentRunMonitor {
  const startedAt = Date.now();
  const startedTick = performance.now();
  const runningTools = new Map<string, { name: string; path?: string }>();
  const filesWritten = new Set<string>();
  let replies = 0;
  let step = 1;
  let publishedState = '';
  let stopped = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveTimeout: (timeout: SubagentTimeout) => void;
  const timedOut = new Promise<SubagentTimeout>(resolve => {
    resolveTimeout = resolve;
  });

  const stop = () => {
    stopped = true;
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
  };
  const expire = (reason: PiSubagentTimeoutReason) => {
    stop();
    resolveTimeout({
      reason,
      elapsedMs: performance.now() - startedTick,
      step,
      runningTools: [...runningTools.values()].map(tool => tool.name),
    });
  };
  const totalTimer = setTimeout(() => expire('total_timeout'), SUBAGENT_TOTAL_TIMEOUT_MS);

  const markActive = () => {
    clearTimeout(idleTimer);
    // A running tool owns its own timeout and may be waiting for user approval,
    // so only the total limit applies until it ends.
    if (stopped || runningTools.size > 0) return;
    idleTimer = setTimeout(() => expire('idle_timeout'), SUBAGENT_IDLE_TIMEOUT_MS);
  };

  const publish = () => {
    if (stopped) return;
    const currentTool = runningTools.values().next().value?.name;
    const state = `${step}|${currentTool ?? ''}|${filesWritten.size}`;
    if (state === publishedState) return;
    publishedState = state;
    options.onProgress({
      step,
      filesWritten: filesWritten.size,
      startedAt,
      ...(currentTool ? { currentTool } : {}),
    });
  };

  markActive();
  publish();

  return {
    timedOut,
    filesWritten,
    stop,
    observe(event) {
      switch (event.type) {
        case 'turn_start':
          // A provider retry starts another turn without a reply, so the step stays the same.
          step = replies + 1;
          break;
        case 'message_update':
          // Streamed output proves the model is alive, but it is not a new step.
          markActive();
          return;
        case 'message_end': {
          const message = event.message as { role?: string; stopReason?: string };
          if (message.role !== 'assistant') return;
          if (message.stopReason === 'error' || message.stopReason === 'aborted') return;
          replies += 1;
          step = replies;
          markActive();
          break;
        }
        case 'tool_execution_start': {
          const changesFile = event.toolName === 'write' || event.toolName === 'edit';
          const path = changesFile && typeof event.args?.path === 'string' ? event.args.path as string : undefined;
          runningTools.set(event.toolCallId, { name: event.toolName, path });
          markActive();
          break;
        }
        case 'tool_execution_end': {
          const path = runningTools.get(event.toolCallId)?.path;
          runningTools.delete(event.toolCallId);
          if (path !== undefined && !event.isError) filesWritten.add(resolve(options.cwd, path));
          markActive();
          break;
        }
        default:
          return;
      }
      publish();
    },
  };
}

export function describeSubagentTimeout(
  timeout: SubagentTimeout,
  run: { cwd: string; canWrite: boolean; filesWritten: ReadonlySet<string>; lastOutput: string },
): string {
  const seconds = Math.round(timeout.elapsedMs / 1000);
  const lines = [
    timeout.reason === 'idle_timeout'
      ? `Subagent stopped automatically after ${SUBAGENT_IDLE_TIMEOUT_MS / 60_000} minutes without progress (no model output, tool start, or tool end). The user did not stop it.`
      : `Subagent stopped automatically at the ${SUBAGENT_TOTAL_TIMEOUT_MS / 60_000}-minute total limit. The user did not stop it.`,
    `It ran for ${Math.floor(seconds / 60)}m ${seconds % 60}s and reached step ${timeout.step}.`,
  ];
  if (timeout.runningTools.length > 0) {
    lines.push(`Unfinished tools: ${timeout.runningTools.join(', ')}. Their effects are unknown; check the current state before retrying them.`);
  }
  if (run.canWrite) {
    const files = [...run.filesWritten].map(path => {
      const local = relative(run.cwd, path);
      return local.startsWith('..') || isAbsolute(local) ? path : local;
    });
    const hidden = files.length - MAX_LISTED_FILES;
    lines.push(files.length > 0
      ? `Files changed by write/edit: ${files.slice(0, MAX_LISTED_FILES).join(', ')}${hidden > 0 ? `, and ${hidden} more` : ''}. bash may have changed others.`
      : 'write/edit changed no files. bash may have changed some.');
  }
  lines.push('Continue from the unfinished part instead of repeating the whole task.');
  if (run.lastOutput.trim()) lines.push('', 'Last output before the stop:', run.lastOutput);
  return lines.join('\n');
}
