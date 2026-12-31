// input: Parent Pi runtime dependencies, a delegated task, and a fixed capability profile
// output: A custom tool and Pi lifecycle Extension that runs an isolated in-memory AgentSession and returns its result
// pos: Built-in transient execution boundary between the parent Agent and host-governed subagents

import { Type } from '@sinclair/typebox';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  type InlineExtension,
  type ModelRuntime,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { withTimeout } from '../../shared/src/utils/with-timeout.ts';
import {
  createSubagentRunMonitor,
  describeSubagentTimeout,
  type SubagentRunMonitor,
} from './subagent-run-monitor.ts';
import {
  PI_SUBAGENT_DETAILS_KIND,
  type PiSubagentDetails,
  type PiSubagentProgressDetails,
  type PiSubagentTaskResult,
  type PiSubagentUsage,
} from '../../shared/src/agent/backend/pi/subagent-contract.ts';
import { createBashTimeoutExtension } from './bash-tool.ts';

const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls', 'web_search', 'web_fetch'] as const;
const WORKSPACE_WRITE_TOOLS = [...READ_ONLY_TOOLS, 'edit', 'write', 'bash'] as const;
const MAX_CONCURRENT_TASKS = 2;
const MAX_TASKS_PER_TURN = 4;
const TIMEOUT_ABORT_GRACE_MS = 5_000;

type SubagentCapability = 'read_only' | 'workspace_write';

const SubagentParameters = Type.Object({
  task: Type.String({
    minLength: 1,
    description: 'One self-contained task with a concrete expected result.',
  }),
  capability: Type.Union([
    Type.Literal('read_only'),
    Type.Literal('workspace_write'),
  ], {
    description: 'Host-enforced tools. Parallel sibling calls must all be read_only.',
  }),
}, { additionalProperties: false });

export interface SubagentHookContext {
  session: AgentSession | null;
  userRequest: string;
}

type SubagentUsage = PiSubagentUsage;
type SubagentResult = PiSubagentTaskResult;
export type SubagentDetails = PiSubagentDetails;

export interface CreateSubagentExtensionOptions {
  cwd: string;
  agentDir: string;
  modelRuntime: ModelRuntime;
  toolDefinitions: ToolDefinition<any, any>[];
  activeSessions?: Set<AgentSession>;
  thinkingLevel?: Parameters<AgentSession['setThinkingLevel']>[0];
  createSessionHooks(context: SubagentHookContext): InlineExtension;
  createProviderHooks?(getSession: () => AgentSession | null): InlineExtension;
  createSession?: (options: CreateAgentSessionOptions) => Promise<AgentSession>;
  /** Diagnostics only; called once per child session before its prompt. */
  observeSession?(session: AgentSession): void;
}

const EMPTY_USAGE: SubagentUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  modelCalls: 0,
};

function getUsage(session: AgentSession): SubagentUsage {
  const stats = session.getSessionStats();
  return {
    input: stats.tokens.input,
    output: stats.tokens.output,
    cacheRead: stats.tokens.cacheRead,
    cacheWrite: stats.tokens.cacheWrite,
    cost: stats.cost,
    modelCalls: stats.assistantMessages,
  };
}

function createConcurrencyGate(limit: number) {
  let active = 0;
  const waiters: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  const wakeNext = () => {
    while (active < limit && waiters.length > 0) {
      const waiter = waiters.shift()!;
      if (waiter.signal?.aborted) {
        waiter.reject(new Error('Subagent execution aborted'));
        continue;
      }
      if (waiter.onAbort) {
        waiter.signal?.removeEventListener('abort', waiter.onAbort);
      }
      active += 1;
      waiter.resolve();
    }
  };

  return async function withConcurrencySlot<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new Error('Subagent execution aborted');

    if (active < limit) {
      active += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter: (typeof waiters)[number] = {
          resolve,
          reject,
          signal,
        };
        if (signal) {
          waiter.onAbort = () => {
            const index = waiters.indexOf(waiter);
            if (index !== -1) waiters.splice(index, 1);
            reject(new Error('Subagent execution aborted'));
          };
          signal.addEventListener('abort', waiter.onAbort, { once: true });
        }
        waiters.push(waiter);
      });
    }

    try {
      return await run();
    } finally {
      active -= 1;
      wakeNext();
    }
  };
}

export function createSubagentExtension(
  options: CreateSubagentExtensionOptions,
): InlineExtension & { tool: ToolDefinition<typeof SubagentParameters> } {
  const createSession = options.createSession ?? (async sessionOptions => {
    const { session } = await createAgentSession(sessionOptions);
    await session.bindExtensions({});
    return session;
  });
  const withConcurrencySlot = createConcurrencyGate(MAX_CONCURRENT_TASKS);

  let callsThisTurn = 0;
  let turnCapability: SubagentCapability | undefined;
  const tool: ToolDefinition<typeof SubagentParameters> = {
    name: 'subagent',
    label: 'Subagent',
    description: 'Run one isolated temporary task with a host-enforced tool capability. Each call is one independently visible subagent.',
    promptSnippet: 'Run one isolated temporary task with host-limited tools.',
    promptGuidelines: [
      'Use subagent only for isolated temporary work that needs tools; use call_llm for tool-free reasoning and spawn_session for persistent user-visible work.',
      'For multiple independent tasks, emit one subagent call per task in the same assistant response. Never combine multiple tasks into one call, and use at most four calls per response.',
      'Parallel sibling calls must all use read_only. A workspace_write call must be the only subagent call in that assistant response.',
    ],
    executionMode: 'parallel',
    parameters: SubagentParameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      callsThisTurn += 1;
      const violatesTaskLimit = callsThisTurn > MAX_TASKS_PER_TURN;
      const mixesWorkspaceWrite = turnCapability !== undefined && (
        turnCapability === 'workspace_write'
        || params.capability === 'workspace_write'
      );
      if (violatesTaskLimit || mixesWorkspaceWrite) {
        const error = violatesTaskLimit
          ? `A maximum of ${MAX_TASKS_PER_TURN} subagent calls is allowed per assistant response`
          : 'workspace_write must be the only subagent call in an assistant response';
        return {
          content: [{ type: 'text', text: error }],
          details: {
            kind: PI_SUBAGENT_DETAILS_KIND,
            isError: true,
            usage: EMPTY_USAGE,
          } satisfies SubagentDetails,
          isError: true,
        };
      }
      turnCapability = params.capability;

      const result = await withConcurrencySlot(signal, async (): Promise<SubagentResult> => {
        const allowedNames: string[] = params.capability === 'workspace_write'
          ? [...WORKSPACE_WRITE_TOOLS]
          : [...READ_ONLY_TOOLS];
        const hookContext: SubagentHookContext = {
          session: null,
          userRequest: params.task,
        };
        let session: AgentSession | null = null;
        let unsubscribe = () => {};
        let abortSession: (() => void) | undefined;
        let monitor: SubagentRunMonitor | undefined;
        let providerError = '';
        let stopReason: string | undefined;

        try {
          if (signal?.aborted) {
            throw new Error('Subagent execution aborted');
          }
          const settingsManager = SettingsManager.inMemory();
          const resourceLoader = new DefaultResourceLoader({
            cwd: options.cwd,
            agentDir: options.agentDir,
            settingsManager,
            extensionFactories: [
              ...(options.createProviderHooks ? [options.createProviderHooks(() => session)] : []),
              options.createSessionHooks(hookContext),
              createBashTimeoutExtension(options.cwd),
            ],
            noExtensions: true,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
          });
          await resourceLoader.reload();

          session = await createSession({
            cwd: options.cwd,
            agentDir: options.agentDir,
            modelRuntime: options.modelRuntime,
            model: ctx.model,
            thinkingLevel: options.thinkingLevel,
            customTools: options.toolDefinitions.filter(
              tool => allowedNames.includes(tool.name),
            ),
            tools: allowedNames,
            sessionManager: SessionManager.inMemory(options.cwd),
            settingsManager,
            resourceLoader,
          });
          hookContext.session = session;
          options.activeSessions?.add(session);
          options.observeSession?.(session);
          abortSession = () => {
            void session?.abort().catch(() => {});
          };
          signal?.addEventListener('abort', abortSession, { once: true });
          // Queued calls start their clocks here, after they get a concurrency slot.
          const runMonitor = createSubagentRunMonitor({
            cwd: options.cwd,
            onProgress: progress => {
              if (signal?.aborted) return;
              // Empty content keeps progress out of the model-visible result.
              onUpdate?.({
                content: [],
                details: { kind: PI_SUBAGENT_DETAILS_KIND, progress } satisfies PiSubagentProgressDetails,
              });
            },
          });
          monitor = runMonitor;
          if (typeof session.subscribe === 'function') {
            unsubscribe = session.subscribe((event: AgentSessionEvent) => {
              runMonitor.observe(event);
              if (event.type !== 'message_end') return;
              const message = event.message as {
                role?: string;
                stopReason?: string;
                errorMessage?: string;
              };
              if (message.role !== 'assistant') return;
              stopReason = message.stopReason;
              providerError = message.stopReason === 'error' && message.errorMessage
                ? message.errorMessage
                : '';
            });
          }

          if (signal?.aborted) {
            await session.abort();
            throw new Error('Subagent execution aborted');
          }
          const prompted = session.prompt([
            'Complete this isolated delegated task.',
            'Use only the available tools. Do not delegate or create sessions.',
            params.capability === 'read_only'
              ? 'Do not modify files or external state.'
              : 'Modify only what the task requires and verify the result.',
            `Task: ${params.task}`,
          ].join('\n'));
          const timeout = await Promise.race([prompted.then(() => undefined), runMonitor.timedOut]);
          if (timeout) {
            // Let aborted tools settle so files and usage are final. A tool that
            // ignores the abort signal must not hold the result any longer.
            await withTimeout(session.abort(), TIMEOUT_ABORT_GRACE_MS, 'Subagent abort timed out').catch(() => {});
          }
          if (signal?.aborted) {
            throw new Error('Subagent execution aborted');
          }
          if (timeout) {
            return {
              task: params.task,
              capability: params.capability,
              status: 'incomplete',
              stopReason: timeout.reason,
              output: describeSubagentTimeout(timeout, {
                cwd: options.cwd,
                canWrite: params.capability === 'workspace_write',
                filesWritten: runMonitor.filesWritten,
                lastOutput: session.getLastAssistantText() ?? '',
              }),
              usage: getUsage(session),
            };
          }
          if (providerError) {
            throw new Error(providerError);
          }

          const output = session.getLastAssistantText() ?? '';
          return {
            task: params.task,
            capability: params.capability,
            status: stopReason === 'aborted' ? 'cancelled' : stopReason === 'length' || !output.trim() ? 'incomplete' : 'completed',
            stopReason,
            output: output || '(no output)',
            usage: getUsage(session),
          };
        } catch (error) {
          if (signal?.aborted) {
            throw new Error('Subagent execution aborted');
          }
          return {
            task: params.task,
            capability: params.capability,
            status: 'failed',
            output: error instanceof Error ? error.message : String(error),
            usage: session ? getUsage(session) : EMPTY_USAGE,
          };
        } finally {
          monitor?.stop();
          unsubscribe();
          if (abortSession) {
            signal?.removeEventListener('abort', abortSession);
          }
          if (session) {
            options.activeSessions?.delete(session);
            session.dispose();
          }
        }
      });

      const details: SubagentDetails = {
        kind: PI_SUBAGENT_DETAILS_KIND,
        result,
        usage: result.usage,
      };

      return {
        content: [{ type: 'text', text: result.output }],
        details,
        isError: result.status !== 'completed',
      };
    },
  };
  return {
    tool,
    name: PI_SUBAGENT_DETAILS_KIND,
    factory(pi) {
      pi.on('tool_result', event => {
        const details = event.details as SubagentDetails | undefined;
        if (details?.kind === PI_SUBAGENT_DETAILS_KIND && (details.isError || (details.result && details.result.status !== 'completed'))) return { isError: true };
      });
      pi.on('turn_start', () => {
        callsThisTurn = 0;
        turnCapability = undefined;
      });
    },
  };
}
