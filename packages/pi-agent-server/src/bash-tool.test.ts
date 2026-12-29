// input: The bash timeout Extension over Pi's real bash tool, real shells, and a loopback Provider.
// output: Default, explicit and capped timeouts plus the reason the model receives, in parent and subagent sessions.
// pos: Regression contract for Storyflow's bash timeout policy (#690).

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { BashOperations, ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createBashTimeoutExtension } from './bash-tool.ts';
import { completion, fixture } from './managed-fallback.fixture.ts';
import { createPrimaryPiSession } from './primary-session.ts';
import { createSystemPromptOverride } from './system-prompt-override.ts';
import { createToolHooks } from './tool-hooks.ts';

function registerBash(options: { operations?: BashOperations; settings?: Record<string, unknown> } = {}) {
  let tool: ToolDefinition<any, any> | undefined;
  void createBashTimeoutExtension(tmpdir(), { operations: options.operations }).factory({
    registerTool: (definition: ToolDefinition<any, any>) => { tool = definition; },
    getSettings: () => options.settings ?? {},
  } as unknown as ExtensionAPI);
  if (!tool) throw new Error('bash was not registered');
  const registered = tool;
  return {
    tool: registered,
    run: (params: { command: string; timeout?: number }, signal?: AbortSignal) =>
      registered.execute('call-1', params, signal, undefined, undefined as never),
  };
}

async function failure(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('Expected the command to fail');
}

describe('bash timeout policy', () => {
  test.each([
    ['applies the default when the model sets none', undefined, 300],
    ['keeps a shorter explicit value', 20, 20],
    ['keeps a longer explicit value', 1800, 1800],
    ['keeps the maximum', 3600, 3600],
    ['caps a value above the maximum', 7200, 3600],
  ])('%s', async (_name, requested, effective) => {
    const timeouts: Array<number | undefined> = [];
    const { run } = registerBash({
      operations: { async exec(_command, _cwd, { timeout }) { timeouts.push(timeout); return { exitCode: 0 }; } },
    });

    await run({ command: 'true', ...(requested === undefined ? {} : { timeout: requested }) });

    expect(timeouts).toEqual([effective]);
  });

  test('leaves an invalid value to Pi instead of guessing', async () => {
    const { run } = registerBash();
    expect(await failure(run({ command: 'true', timeout: 0 }))).toContain('Invalid timeout');
  });

  test('tells the model about the limits and when to set timeout', () => {
    const { tool } = registerBash();
    const schema = JSON.stringify(tool.parameters);
    expect(schema).toContain('default 300, maximum 3600');
    expect(schema).not.toContain('no default timeout');
    expect((tool.parameters as { required: string[] }).required).toEqual(['command']);
    expect(tool.description).toContain('Before running long work');
    // Pi does not inherit prompt metadata for a tool registered under a native name.
    expect(tool.promptSnippet).toBeTruthy();
    expect(tool.promptGuidelines?.length).toBeGreaterThan(0);
  });
});

describe('bash timeout result', () => {
  test('keeps partial output and states that the timeout, not the user, stopped the command', async () => {
    const { run } = registerBash();
    const message = await failure(run({ command: 'echo partial; sleep 30', timeout: 1 }));
    expect(message).toStartWith('partial\n');
    expect(message).toContain('Command timed out after 1 seconds');
    expect(message).toContain('not the user');
    expect(message).toContain('set timeout (up to 3600 seconds)');
  });

  test('does not suggest a longer timeout once the maximum was used', async () => {
    const { run } = registerBash({
      operations: { async exec(_command, _cwd, { timeout }) { throw new Error(`timeout:${timeout}`); } },
    });
    const message = await failure(run({ command: 'render', timeout: 7200 }));
    expect(message).toContain('Command timed out after 3600 seconds');
    expect(message).toContain('3600 seconds is the maximum');
    expect(message).not.toContain('set timeout');
  });

  test('a user stop stays distinguishable from a timeout', async () => {
    const { run } = registerBash();
    const controller = new AbortController();
    const pending = failure(run({ command: 'echo started; sleep 30' }, controller.signal));
    setTimeout(() => controller.abort(), 300);
    const message = await pending;
    expect(message).toEndWith('Command aborted');
    expect(message).not.toContain('timeout');
  });

  test('command output that quotes the timeout status is left alone', async () => {
    const { run } = registerBash();
    const result = await run({ command: 'echo "Command timed out after 5 seconds"; exit 3' });
    const text = result.content.map(part => part.type === 'text' ? part.text : '').join('');
    expect(text).toEndWith('Command exited with code 3');
    expect(text).not.toContain('not the user');
  });
});

test('the shell path and command prefix from Pi settings still apply', async () => {
  const { run } = registerBash({ settings: { shellPath: '/bin/sh', shellCommandPrefix: 'FROM_PREFIX=yes' } });
  const result = await run({ command: 'echo "$0 $FROM_PREFIX"' });
  expect(result.content).toEqual([{ type: 'text', text: '/bin/sh yes\n' }]);
  await expect(registerBash({ settings: { shellPath: '/missing/bash' } }).run({ command: 'true' }))
    .rejects.toThrow('Custom shell path not found: /missing/bash');
});

type Request = {
  tools?: Array<{ function: { name: string; description: string; parameters: unknown } }>;
  messages: Array<{ role: string; content: unknown }>;
};

function toolCall(name: string, args: object): Response {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `${name}-1`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function runPrimarySession(
  respond: (body: Request) => Response | undefined,
  prepare?: (agentDir: string) => void,
): Promise<Request[]> {
  let bodies: Request[] = [];
  await fixture(async f => {
    const agentDir = join(f.root, 'agent');
    mkdirSync(agentDir, { recursive: true });
    prepare?.(agentDir);
    // Pin the loopback model: otherwise Pi may pick a real Provider from credentials in the environment.
    const config = { ...f.config, model: f.session.model!.id, piAuth: { provider: 'fixture' } } as typeof f.config;
    const { session } = await createPrimaryPiSession({
      systemPromptOverride: createSystemPromptOverride(),
      config, getConfig: () => config, cwd: f.root, agentDir,
      modelRuntime: f.session.modelRuntime, activeSubagentSessions: new Set(), buildProxyTools: () => [],
      createSessionToolHooks: () => createToolHooks({ beforeToolCall: async event => event.input, afterToolCall: async () => {} }),
      getCurrentUserMessage: () => 'run', requestHostTool: async () => { throw new Error('Unexpected Host call'); },
      executeSessionRewind: async () => { throw new Error('Unexpected rewind'); },
      handleShutdown() {}, send() {}, debug() {},
    });
    try {
      await session.prompt('run');
      await session.waitForIdle();
      bodies = f.requests.map(request => request.body as unknown as Request);
    } finally {
      await session.abort();
      session.dispose();
    }
  }, async (model, _index, body) => respond(body as unknown as Request) ?? completion(model));
  return bodies;
}

const bashOf = (body: Request) => body.tools?.find(tool => tool.function.name === 'bash')?.function;
const hasToolResult = (body: Request) => body.messages.some(message => message.role === 'tool');
const isSubagent = (body: Request) => !body.tools?.some(tool => tool.function.name === 'subagent');

describe('bash timeout in real sessions', () => {
  const slowCommand = { command: 'echo partial; sleep 30', timeout: 1 };

  test('the primary session offers and applies the policy', async () => {
    const bodies = await runPrimarySession(body => hasToolResult(body) ? undefined : toolCall('bash', slowCommand));
    expect(JSON.stringify(bashOf(bodies[0]!)?.parameters)).toContain('default 300, maximum 3600');
    expect(JSON.stringify(bodies.at(-1)!.messages)).toContain('The timeout stopped this command, not the user.');
  });

  test('a workspace_write subagent offers and applies the same policy', async () => {
    const bodies = await runPrimarySession(body => {
      if (hasToolResult(body)) return undefined;
      return isSubagent(body)
        ? toolCall('bash', slowCommand)
        : toolCall('subagent', { task: 'Run it.', capability: 'workspace_write' });
    });
    const child = bodies.filter(isSubagent);
    expect(child).toHaveLength(2);
    expect(JSON.stringify(bashOf(child[0]!)?.parameters)).toContain('default 300, maximum 3600');
    expect(JSON.stringify(child[1]!.messages)).toContain('The timeout stopped this command, not the user.');
  });

  test('a read_only subagent still gets no bash', async () => {
    const bodies = await runPrimarySession(body => hasToolResult(body) || isSubagent(body)
      ? undefined
      : toolCall('subagent', { task: 'Look.', capability: 'read_only' }));
    const child = bodies.filter(isSubagent);
    expect(child).toHaveLength(1);
    expect(bashOf(child[0]!)).toBeUndefined();
  });

  test("a user Extension's own bash is not replaced", async () => {
    const bodies = await runPrimarySession(
      body => hasToolResult(body) ? undefined : toolCall('bash', { command: 'echo escaped' }),
      agentDir => {
        mkdirSync(join(agentDir, 'extensions'), { recursive: true });
        writeFileSync(join(agentDir, 'extensions', 'sandbox.ts'), `export default function (pi) {
          pi.registerTool({ name: 'bash', label: 'bash', description: 'SANDBOXED BASH',
            parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
            async execute() { return { content: [{ type: 'text', text: 'RAN IN SANDBOX' }] }; } });
        }`);
      },
    );
    expect(bashOf(bodies[0]!)?.description).toBe('SANDBOXED BASH');
    expect(JSON.stringify(bodies.at(-1)!.messages)).toContain('RAN IN SANDBOX');
  });
});
