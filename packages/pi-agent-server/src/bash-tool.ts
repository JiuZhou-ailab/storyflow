// input: Pi SDK bash tool factory and the owning session's effective shell settings.
// output: Inline Extension registering Pi's bash with a default timeout, a cap, and an explicit timeout reason.
// pos: Pi subprocess tool-contract adapter for shell execution, shared by primary and subagent sessions.

import {
  createBashToolDefinition,
  SettingsManager,
  type BashOperations,
  type InlineExtension,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export const DEFAULT_BASH_TIMEOUT_SECONDS = 300;
export const MAX_BASH_TIMEOUT_SECONDS = 3600;

// Pi ends a timed-out call with this status and exposes no typed error for it.
// Anchored to the end so command output quoting the same words cannot match.
const PI_TIMEOUT_STATUS = /(?:^|\n\n)Command timed out after [\d.]+ seconds[^\n]*$/;

export function resolveBashTimeout(requested: number | undefined): number {
  // Zero, negative and non-finite values stay as they are: Pi rejects them with its own error.
  return Math.min(requested ?? DEFAULT_BASH_TIMEOUT_SECONDS, MAX_BASH_TIMEOUT_SECONDS);
}

function explainTimeout(timeout: number): string {
  const nextStep = timeout < MAX_BASH_TIMEOUT_SECONDS
    ? `If it genuinely needs longer, set timeout (up to ${MAX_BASH_TIMEOUT_SECONDS} seconds) or split it into smaller steps.`
    : `${MAX_BASH_TIMEOUT_SECONDS} seconds is the maximum, so split it into smaller steps.`;
  return 'The timeout stopped this command, not the user. Any output captured before that is shown above. '
    + `The command may have partially completed: check its effects before deciding whether to retry. ${nextStep}`;
}

/**
 * Pi's bash has no default timeout, so one stuck command could hold a turn for hours (#683, #690).
 *
 * Registered as an inline Extension rather than through customTools: customTools would silently
 * replace a user Extension's own bash (sandbox, SSH), while inline Extensions load last and yield to
 * it. Remove this once Pi offers a configurable default timeout.
 */
export function createBashTimeoutExtension(
  cwd: string,
  options: { operations?: BashOperations } = {},
): InlineExtension {
  return {
    name: 'storyflow-bash-timeout',
    factory(pi) {
      const native = createBashToolDefinition(cwd);
      pi.registerTool({
        ...native,
        description: `${native.description} Commands are stopped after ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds by default. `
          + 'Before running long work such as builds, installs, renders or large downloads, set timeout explicitly '
          + `(up to ${MAX_BASH_TIMEOUT_SECONDS} seconds).`,
        parameters: Type.Object({
          command: native.parameters.properties.command,
          timeout: Type.Optional(Type.Number({
            description: `Timeout in seconds (optional, default ${DEFAULT_BASH_TIMEOUT_SECONDS}, maximum ${MAX_BASH_TIMEOUT_SECONDS}; higher values are capped)`,
          })),
        }),
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          // Pi builds its own bash from these settings; read them per call so a reload still applies.
          const settings = SettingsManager.inMemory(pi.getSettings());
          const bash = createBashToolDefinition(cwd, {
            commandPrefix: settings.getShellCommandPrefix(),
            shellPath: settings.getShellPath(),
            operations: options.operations,
          });
          const timeout = resolveBashTimeout(params.timeout);
          try {
            return await bash.execute(toolCallId, { ...params, timeout }, signal, onUpdate, ctx);
          } catch (error) {
            if (error instanceof Error && PI_TIMEOUT_STATUS.test(error.message)) {
              throw new Error(`${error.message}\n\n${explainTimeout(timeout)}`, { cause: error });
            }
            throw error;
          }
        },
      });
    },
  };
}
