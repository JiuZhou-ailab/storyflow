// input: Subagent tool calls backed by a scripted child session and a fake clock
// output: Proof of progress reporting, idle and total limits, and timeout-versus-user-stop results
// pos: Behavior test for the Subagent Run watchdog through the public tool contract

import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import type { AgentSession, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createSubagentExtension } from './subagent-tool.ts';

const MINUTE = 60_000;
const reply = (stopReason = 'toolUse') => ({ type: 'message_end', message: { role: 'assistant', stopReason } });
const toolStart = (toolCallId: string, toolName: string, args: object = {}) => ({ type: 'tool_execution_start', toolCallId, toolName, args });
const toolEnd = (toolCallId: string, isError = false) => ({ type: 'tool_execution_end', toolCallId, isError });

interface Child {
  emit(...events: object[]): void;
  finish(): void;
  aborted: boolean;
  disposed: boolean;
}

/** Starts one child per execute() call. `ignoresAbort` models a tool that never settles. */
function createHarness({ ignoresAbort = false } = {}) {
  const children: Child[] = [];
  const waiters: Array<() => void> = [];
  const extension = createSubagentExtension({
    cwd: '/workspace',
    agentDir: '/agent',
    modelRuntime: {} as never,
    toolDefinitions: [],
    createSessionHooks: () => ({ name: 'test-hooks', factory() {} }),
    async createSession() {
      let listener: ((event: object) => void) | undefined;
      let finish!: () => void;
      const finished = new Promise<void>(resolve => { finish = resolve; });
      const child: Child = {
        emit: (...events) => events.forEach(event => listener?.(event)),
        finish: () => finish(),
        aborted: false,
        disposed: false,
      };
      return {
        subscribe(next: (event: object) => void) {
          listener = next;
          return () => { listener = undefined; };
        },
        prompt() {
          children.push(child);
          waiters.shift()?.();
          return finished;
        },
        async abort() {
          child.aborted = true;
          if (ignoresAbort) await new Promise(() => {});
          finish();
        },
        dispose() { child.disposed = true; },
        getLastAssistantText: () => 'Chapter 3 is half done.',
        getSessionStats: () => ({
          tokens: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, total: 10 }, cost: 0, assistantMessages: 2,
        }),
      } as unknown as AgentSession;
    },
  });

  return {
    children,
    async start(capability: 'read_only' | 'workspace_write' = 'workspace_write') {
      const updates: any[] = [];
      const controller = new AbortController();
      const started = new Promise<void>(resolve => { waiters.push(resolve); });
      const result = extension.tool.execute(
        `call-${children.length}`, { task: 'write chapters', capability }, controller.signal,
        update => updates.push(update), { model: undefined } as ExtensionContext,
      ) as Promise<any>;
      result.catch(() => {});
      return { updates, controller, started, result, progress: () => updates.map(update => update.details.progress) };
    },
  };
}

describe('subagent run monitor', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  test('reports step, current tool, and distinct written files only when they change', async () => {
    const harness = createHarness();
    const run = await harness.start();
    await run.started;
    const [child] = harness.children;
    const startedAt = Date.now();

    child!.emit({ type: 'turn_start' }, reply('error'), { type: 'turn_start' }); // Provider retry: still step 1.
    child!.emit(reply(), toolStart('a', 'write', { path: 'ch1.md' }), toolStart('b', 'bash'));
    child!.emit(toolEnd('a'), toolEnd('b'), { type: 'turn_start' });
    child!.emit(reply(), toolStart('c', 'edit', { path: '/workspace/ch1.md' }), toolEnd('c'));
    child!.emit(toolStart('d', 'write', { path: 'ch2.md' }), toolEnd('d', true));
    child!.finish();
    const result = await run.result;

    expect(run.progress()).toEqual([
      { step: 1, filesWritten: 0, startedAt },
      { step: 1, filesWritten: 0, startedAt, currentTool: 'write' },
      { step: 1, filesWritten: 1, startedAt, currentTool: 'bash' },
      { step: 1, filesWritten: 1, startedAt },
      { step: 2, filesWritten: 1, startedAt },
      { step: 2, filesWritten: 1, startedAt, currentTool: 'edit' },
      { step: 2, filesWritten: 1, startedAt },
      { step: 2, filesWritten: 1, startedAt, currentTool: 'write' },
      { step: 2, filesWritten: 1, startedAt },
    ]);
    expect(run.updates.every(update => update.content.length === 0)).toBe(true);
    expect(result.details.result.status).toBe('completed');
    expect(jest.getTimerCount()).toBe(0);
  });

  test('stops after 10 minutes without progress and explains the reason', async () => {
    const harness = createHarness();
    const run = await harness.start();
    await run.started;
    const [child] = harness.children;

    child!.emit(reply(), toolStart('a', 'write', { path: 'ch1.md' }), toolEnd('a'));
    jest.advanceTimersByTime(10 * MINUTE - 1);
    child!.emit({ type: 'message_update' }); // Streaming output restarts the idle clock.
    jest.advanceTimersByTime(10 * MINUTE - 1);
    expect(child!.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    const result = await run.result;

    expect(child).toMatchObject({ aborted: true, disposed: true });
    expect(result.isError).toBe(true);
    expect(result.details.result).toMatchObject({ status: 'incomplete', stopReason: 'idle_timeout', usage: { input: 7 } });
    expect(result.content[0].text).toBe([
      'Subagent stopped automatically after 10 minutes without progress (no model output, tool start, or tool end). The user did not stop it.',
      'It ran for 20m 0s and reached step 1.',
      'Files changed by write/edit: ch1.md. bash may have changed others.',
      'Continue from the unfinished part instead of repeating the whole task.',
      '',
      'Last output before the stop:',
      'Chapter 3 is half done.',
    ].join('\n'));
    expect(jest.getTimerCount()).toBe(0);
  });

  test('failed provider attempts do not postpone the idle limit', async () => {
    const harness = createHarness();
    const run = await harness.start('read_only');
    await run.started;
    jest.advanceTimersByTime(9 * MINUTE);
    harness.children[0]!.emit(reply('error'), { type: 'turn_start' });
    jest.advanceTimersByTime(MINUTE);
    const result = await run.result;
    expect(result.details.result.stopReason).toBe('idle_timeout');
    expect(result.content[0].text).not.toContain('write/edit');
  });

  test('a running tool suspends the idle limit but not the 45-minute total limit', async () => {
    const harness = createHarness();
    const run = await harness.start();
    await run.started;
    const [child] = harness.children;

    child!.emit(reply(), toolStart('a', 'bash'));
    jest.advanceTimersByTime(45 * MINUTE - 1);
    expect(child!.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    const result = await run.result;

    expect(result.details.result).toMatchObject({ status: 'incomplete', stopReason: 'total_timeout' });
    expect(result.content[0].text).toContain('45-minute total limit');
    expect(result.content[0].text).toContain('Unfinished tools: bash.');
  });

  test('steady progress still ends at the total limit', async () => {
    const harness = createHarness();
    const run = await harness.start();
    await run.started;
    for (let minute = 0; minute < 45; minute += 5) {
      harness.children[0]!.emit(reply());
      jest.advanceTimersByTime(5 * MINUTE);
    }
    expect((await run.result).details.result.stopReason).toBe('total_timeout');
  });

  test('returns after a bounded wait when the child ignores abort', async () => {
    const harness = createHarness({ ignoresAbort: true });
    const run = await harness.start();
    await run.started;
    jest.advanceTimersByTime(10 * MINUTE);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.children[0]).toMatchObject({ aborted: true, disposed: false });
    jest.advanceTimersByTime(5_000);
    expect((await run.result).details.result.stopReason).toBe('idle_timeout');
    expect(harness.children[0]!.disposed).toBe(true);
  });

  test('a user stop is not reported as a timeout and ends progress updates', async () => {
    const harness = createHarness();
    const run = await harness.start();
    await run.started;
    const [child] = harness.children;
    child!.emit(reply(), toolStart('a', 'bash'));
    const updatesBeforeStop = run.updates.length;

    run.controller.abort();
    child!.emit(toolEnd('a', true));

    await expect(run.result).rejects.toThrow('Subagent execution aborted');
    expect(run.updates).toHaveLength(updatesBeforeStop);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a queued run starts its clocks only after it gets a slot', async () => {
    const harness = createHarness();
    const first = await harness.start('read_only');
    const second = await harness.start('read_only');
    await Promise.all([first.started, second.started]);
    const queued = await harness.start('read_only');

    jest.advanceTimersByTime(9 * MINUTE);
    expect(queued.updates).toHaveLength(0);
    harness.children[0]!.finish();
    await queued.started;
    expect(queued.progress()).toEqual([{ step: 1, filesWritten: 0, startedAt: Date.now() }]);

    jest.advanceTimersByTime(MINUTE);
    expect((await second.result).details.result.stopReason).toBe('idle_timeout');
    expect(harness.children[2]!.aborted).toBe(false);
    harness.children[2]!.finish();
    expect((await queued.result).details.result.status).toBe('completed');
  });
});
