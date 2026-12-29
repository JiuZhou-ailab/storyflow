// input: Real SessionManager, Pi subprocess and a loopback model calling SubmitPlan
// output: Handoff settlement and exactly-once continuation through the desktop send path
// pos: Regression for #593, isolated because imports capture config paths
import { afterAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '../../../..');
// Module-level isolation is intentional: config paths are captured on first import.
const root = await mkdtemp(join(tmpdir(), 'storyflow-handoff-'));
const previousEnv = { HOME: process.env.HOME, CRAFT_CONFIG_DIR: process.env.CRAFT_CONFIG_DIR,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
process.env.HOME = root;
process.env.CRAFT_CONFIG_DIR = join(root, '.craft-agent');
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
afterAll(async () => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});
const { SessionManager, setSessionPlatform } = await import('./SessionManager.ts');
const { createHeadlessPlatform } = await import('../runtime/platform-headless.ts');
const { getCredentialManager } = await import('../../../shared/src/credentials/manager.ts');
const { getSessionFilePath, getSessionPath, getSessionPlansPath } = await import('../../../shared/src/sessions/storage.ts');

const { getLastApiError, setStoredError } = await import('../../../shared/src/provider-diagnostics.ts');

type Scenario = 'handoff' | 'extension' | 'host' | 'watchdog' | 'rewind' | 'delete' | 'exit' | 'quit' | 'crash' | 'approve' | 'reject' | 'send';
async function runScenario(scenario: Scenario) {
  const planDecision = scenario === 'approve' || scenario === 'reject' || scenario === 'send';
  const configDir = process.env.CRAFT_CONFIG_DIR!;
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  const project = join(root, scenario);
  await mkdir(project, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await cp(join(repo, 'apps/electron/resources/config-defaults.json'), join(configDir, 'config-defaults.json'));

  let planPath = '';
  const captures: string[] = [];
  const events: Array<{ type: string }> = [];
  const unexpectedRequest = Promise.withResolvers<void>();
  const stopRequest = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const continuation = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const orphan = Promise.withResolvers<void>();
  const manuscript = join(project, 'chapter.md');
  let oldChild: ChildProcessWithoutNullStreams | undefined;
  let exitedBeforeRetry = false;
  const entered = Promise.withResolvers<void>();
  const inputs: string[] = [];
  let feedbackAt = 0;
  let arrivedAt = 0;
  let waitingForStop = false;
  let pendingIds: string[] | undefined;
  let staleDiagnostic = false;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname === '/entered') {
      entered.resolve();
      return new Response('ok');
    }
    const raw = await request.text();
    captures.push(raw);
    const call = captures.length;
    const { model, messages } = JSON.parse(raw);
    const latest = JSON.stringify(messages.at(-1).content);
    inputs.push(latest);
    if (call === 1 && (scenario === 'host' || scenario === 'watchdog' || scenario === 'rewind' || scenario === 'delete' || scenario === 'exit' || scenario === 'quit' || scenario === 'crash')) {
      // Keep the real Pi tool IPC pending at the host dispatch boundary.
      runtimeSession().agent.routeToolCall = () => {
        entered.resolve();
        return new Promise<never>(() => {});
      };
    }
    if ((latest.includes('RECOVER_继续') || latest.includes('AFTER_STOP')) && oldChild) {
      arrivedAt = Date.now();
      exitedBeforeRetry = oldChild.exitCode !== null || oldChild.signalCode !== null;
    }
    const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: `call-${call}`, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;

    if (planDecision && call === 1) {
      entered.resolve();
      await release.promise;
    }
    if (scenario === 'handoff') {
      if (latest.includes('EXTENSION_CONTINUATION')) {
        continuation.resolve();
        await release.promise;
      }
      if (latest.includes('ORPHAN') || latest.includes('STOP_ME') || (call > 1 && !raw.includes('RESUME_'))) {
        if (latest.includes('ORPHAN')) orphan.resolve();
        else if (latest.includes('STOP_ME')) stopRequest.resolve();
        else unexpectedRequest.resolve();
        // An unwanted second model call after SubmitPlan stays in flight.
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode(chunk({ role: 'assistant' })));
        } }), { headers: { 'content-type': 'text/event-stream' } });
      }
    }
    const tool = scenario === 'extension' && call === 1
      ? { name: 'hang', arguments: '{}' }
      : call === 1
        ? { name: 'mcp__session__SubmitPlan', arguments: JSON.stringify({ planPath }) }
        : latest.includes('RESUME_继续1') && messages.at(-1).role === 'user'
          ? { name: 'write', arguments: JSON.stringify({ path: manuscript, content: '第一章' }) }
          : undefined;
    const delta = tool
      ? { tool_calls: [{ index: 0, id: `tool_${call}`, type: 'function', function: tool }] }
      : { content: `Finished ${call}` };
    return new Response(chunk({ role: 'assistant' }) + chunk(delta) +
      chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  // Pi detects DeepSeek compatibility from this path; all requests still hit loopback.
  const runtime = { baseUrl: `http://127.0.0.1:${server.port}/deepseek.com/v1`,
    customEndpoint: { api: 'openai-completions' as const },
    customModels: [{ id: 'deepseek-v4-flash', supportsThinking: true, contextWindow: 1_000_000 }] };
  const shimDir = join(root, 'packages/pi-agent-server/dist');
  await mkdir(shimDir, { recursive: true });
  if (!await Bun.file(join(shimDir, 'index.js')).exists()) await symlink(join(repo, 'packages/pi-agent-server/src/index.ts'), join(shimDir, 'index.js'));
  const platform = createHeadlessPlatform();
  platform.appRootPath = root;
  const log = () => {};
  platform.logger = { info: log, warn: log, error: log, debug: log };
  setSessionPlatform(platform);
  const manager = new SessionManager();
  let sessionId = '';
  const runtimeSession = () => (manager as unknown as { sessions: Map<string, {
    processingGeneration: number;
    agent: { routeToolCall: () => Promise<never>; subprocess: ChildProcessWithoutNullStreams; getSessionId(): string; activePromptId: string | null };
  }> }).sessions.get(sessionId)!;
  /** Messages in session.jsonl that carry a turn's measurements or interruption reason. */
  const readTurnRecords = async () => (await readFile(getSessionFilePath(project, sessionId), 'utf8')).trim().split('\n').slice(1)
    .map(line => JSON.parse(line))
    .filter(message => message.turnMetrics || message.interruptReason)
    .map(message => ({
      type: message.type,
      interruptReason: message.interruptReason,
      stopReasons: message.turnMetrics?.modelCalls?.map((call: { stopReason?: string }) => call.stopReason),
    }));
  const pendingAtComplete: boolean[] = [];
  manager.setEventSink((_channel, _target, event) => {
    if (planDecision && event.type === 'plan_submitted') {
      // Leave a recent diagnostic after the successful provider response cleared the file.
      const dir = getSessionPath(project, sessionId);
      setStoredError({ status: 400, statusText: 'Bad Request', message: 'STALE', timestamp: Date.now() - 10000 }, dir);
      staleDiagnostic = getLastApiError(dir)?.message === 'STALE';
    }
    if (event.type === 'complete') {
      pendingAtComplete.push(!!runtimeSession().agent?.activePromptId);
      pendingIds = event.pendingQueuedMessageIds;
      if (captures.at(-1)?.includes('AFTER_STOP') || (planDecision && captures.length > 1)) resumed.resolve();
    }
    if (event.type === 'interrupted' || (scenario === 'watchdog' && event.type === 'error')) feedbackAt ||= Date.now();
    if (event.type === 'user_message' && event.status === 'queued') waitingForStop = !!event.waitingForStop;
    events.push(event);
    if (event.type === 'permission_request') manager.respondToPermission(sessionId, event.request.requestId, true, false);
  });
  try {
    await mkdir(join(project, '.craft-agent'), { recursive: true });
    await writeFile(join(project, '.craft-agent/config.json'), JSON.stringify({ id: 'directory', name: 'Fixture', slug: 'fixture', createdAt: 1, updatedAt: 1 }));
    await writeFile(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [{ id: 'fixture', name: 'Fixture', rootPath: project, createdAt: 1, directoryConfigId: 'directory', defaultEnabledSourceRefs: [] }],
      activeWorkspaceId: 'fixture', defaultLlmConnection: 'loopback',
      llmConnections: [{ slug: 'loopback', name: 'Loopback', providerType: 'pi_compat', authType: 'api_key', piAuthProvider: 'openai', baseUrl: runtime.baseUrl, customEndpoint: runtime.customEndpoint, models: runtime.customModels, defaultModel: 'deepseek-v4-flash', createdAt: 1 }],
    }));
    await getCredentialManager().setLlmApiKey('loopback', 'loopback-only');
    const session = await manager.createSession('fixture', { permissionMode: 'allow-all', thinkingLevel: 'high', llmConnection: 'loopback', model: 'deepseek-v4-flash' });
    sessionId = session.id;

    if (scenario === 'extension') {
      await mkdir(join(agentDir, 'extensions'), { recursive: true });
      await writeFile(join(agentDir, 'extensions', 'hang.ts'), `
        export default pi => pi.registerTool({
          name: 'hang', label: 'hang', description: 'never returns',
          parameters: { type: 'object', properties: {} },
          async execute() {
            await fetch('http://127.0.0.1:${server.port}/entered');
            return new Promise(() => {});
          }
        });
      `);
    }
    if (scenario === 'host' || scenario === 'watchdog' || scenario === 'extension' || scenario === 'rewind' || scenario === 'delete' || scenario === 'exit' || scenario === 'quit' || scenario === 'crash') {
      const running = manager.sendMessage(sessionId, 'HANG');
      await Promise.race([entered.promise, running.then(() => { throw new Error('Tool did not block'); })]);
      oldChild = runtimeSession().agent.subprocess;
      if (scenario === 'quit' || scenario === 'crash') {
        if (scenario === 'crash') {
          oldChild.kill('SIGTERM');
          await running;
          await manager.flushAllSessions();
        } else await manager.shutdown(running);
        expect(await readTurnRecords()).toEqual([scenario === 'crash'
          ? { type: 'error', interruptReason: undefined, stopReasons: ['toolUse'] }
          : { type: 'info', interruptReason: 'app_exit', stopReasons: ['toolUse'] }]);
        return;
      }
      const start = Date.now();
      const stop = scenario === 'watchdog'
        ? (manager as unknown as { handleTurnWatchdogTimeout(id: string, generation: number, timeout: object): void })
          .handleTurnWatchdogTimeout(sessionId, runtimeSession().processingGeneration, { reason: 'hard', elapsedMs: 43200000 })
        : manager.cancelProcessing(sessionId);
      await Bun.sleep(300);
      const stillRunning = oldChild.exitCode === null && oldChild.signalCode === null;
      if (scenario === 'host') await manager.cancelProcessing(sessionId);
      if (scenario === 'delete') {
        const firstUserMessageId = (await manager.getSession(sessionId))?.messages
          .find(message => message.role === 'user')?.id;
        expect(firstUserMessageId).toBeDefined();
        const rewind = manager.rewindUserMessage(sessionId, firstUserMessageId!);
        const rewindResult = rewind.then(() => undefined, error => error);
        const sessionDirectory = getSessionPath(project, sessionId);
        expect(existsSync(sessionDirectory)).toBe(true);
        await manager.deleteSession(sessionId);
        expect(await rewindResult).toBeInstanceOf(Error);
        expect(oldChild.exitCode !== null || oldChild.signalCode !== null).toBe(true);
        expect(await manager.getSession(sessionId)).toBeNull();
        expect(existsSync(sessionDirectory)).toBe(false);
        return;
      }
      if (scenario === 'exit') {
        const firstUserMessageId = (await manager.getSession(sessionId))?.messages
          .find(message => message.role === 'user')?.id;
        expect(firstUserMessageId).toBeDefined();
        const file = getSessionFilePath(project, sessionId);
        const rewind = manager.rewindUserMessage(sessionId, firstUserMessageId!);
        const rewindResult = rewind.then(() => undefined, error => error);
        await manager.shutdown();
        expect(await rewindResult).toBeInstanceOf(Error);
        expect(oldChild.exitCode !== null || oldChild.signalCode !== null).toBe(true);
        const after = await readFile(file, 'utf8');
        // Shutdown may append its normal tool/interruption records. The edit
        // must not truncate the original user history while that cleanup runs.
        expect(after).toContain('"content":"HANG"');
        expect(after).toContain('"content":"Response interrupted"');
        return;
      }
      if (scenario === 'rewind') {
        const firstUserMessageId = (await manager.getSession(sessionId))?.messages
          .find(message => message.role === 'user')?.id;
        expect(firstUserMessageId).toBeDefined();
        // Start rewind while the real stop is still waiting for Pi's native
        // settlement. It must wait outside the runtime lock and then succeed.
        await manager.rewindUserMessage(sessionId, firstUserMessageId!);
        expect(stillRunning).toBe(true);
        expect((await manager.getSession(sessionId))?.isProcessing).toBe(false);
        return;
      }
      const sent = Date.now();
      let ack = 0;
      const accepted = Promise.withResolvers<void>();
      const next = manager.sendMessage(sessionId, 'AFTER_STOP', undefined, undefined, undefined, undefined, () => {
        ack = Date.now() - sent;
        accepted.resolve();
      });
      await accepted.promise;
      const file = getSessionFilePath(project, sessionId);
      const snapshot = await readFile(file, 'utf8');
      const sessionAtAck = await manager.getSession(sessionId);
      // getSession shares the live message objects. Capture before replay mutates isQueued.
      const queuedAtAck = sessionAtAck?.messages.find(m => m.content === 'AFTER_STOP')?.isQueued;
      await Promise.all([stop, running, next, resumed.promise]);
      const history = await readFile(file, 'utf8');
      console.log(scenario, { feedbackMs: feedbackAt - start, ackMs: ack, arrivalMs: arrivedAt - start });
      expect(stillRunning).toBe(true);
      expect(sessionAtAck?.isProcessing).toBe(false);
      expect(queuedAtAck).toBe(true);
      expect(feedbackAt - start).toBeGreaterThanOrEqual(0);
      expect(feedbackAt - start).toBeLessThan(1000);
      expect(ack).toBeLessThan(1000);
      expect(waitingForStop).toBe(true);
      expect(snapshot).toContain('AFTER_STOP');
      expect(snapshot).toContain('"isQueued":true');
      expect(history).not.toContain('Pi subprocess exited');
      // A second Stop adds another notice; the measurements go on the last one.
      expect((await readTurnRecords()).find(record => record.stopReasons)).toEqual({
        type: scenario === 'watchdog' ? 'error' : 'info',
        interruptReason: scenario === 'watchdog' ? 'timeout' : 'user_stop',
        stopReasons: ['toolUse'],
      });
      if (scenario === 'watchdog') expect(history).toContain('正在停止');
      expect(events.filter(e => e.type === 'error' || e.type === 'typed_error')).toHaveLength(scenario === 'watchdog' ? 1 : 0);
      expect(exitedBeforeRetry).toBe(true);
      expect(captures).toHaveLength(2);
      expect(captures[1]!.match(/AFTER_STOP/g)).toHaveLength(1);
      return;
    }
    const plans = getSessionPlansPath(project, sessionId);
    await mkdir(plans, { recursive: true });
    planPath = join(plans, 'draft.md');
    await writeFile(planPath, 'Edit the manuscript');
    if (planDecision) {
      const run = manager.sendMessage(sessionId, 'plan');
      await entered.promise;
      await manager.sendMessage(sessionId, 'OLDER', undefined, undefined, { optimisticMessageId: 'older' });
      release.resolve();
      await run;
      expect(staleDiagnostic).toBe(true);
      expect(events.filter(e => e.type === 'typed_error')).toEqual([]);
      expect(events.filter(e => e.type === 'plan_submitted')).toHaveLength(1);
      expect(pendingIds).toEqual(['older']);
      expect(inputs).toHaveLength(1);
      const held = await manager.getSession(sessionId);
      expect(held?.messages.filter(m => !m.isQueued).at(-1)?.role).toBe('plan');
      expect(held?.messages.find(m => m.id === 'older')?.isQueued).toBe(true);
      expect(await readTurnRecords()).toEqual([{ type: 'plan', interruptReason: undefined, stopReasons: ['toolUse'] }]);
      const decision = scenario === 'approve' ? 'Plan approved' : scenario === 'reject' ? '拒绝该计划' : 'NEW_INPUT';
      if (scenario === 'approve') await manager.acceptPlan(sessionId);
      else await manager.sendMessage(sessionId, decision);
      await resumed.promise;
      expect(inputs).toHaveLength(3);
      expect(inputs[1]).toContain('OLDER');
      expect(inputs[2]).toContain(decision);
      expect(events.filter(e => e.type === 'error' || e.type === 'typed_error')).toEqual([]);
      return;
    }
    await manager.sendMessage(sessionId, 'plan');
    // On the broken Host, let the unowned continuation reach the provider
    // before trying both retries. No sleeps or timing assumptions.
    if (pendingAtComplete[0]) await unexpectedRequest.promise;
    await manager.sendMessage(sessionId, 'RESUME_继续1');
    await manager.sendMessage(sessionId, 'RESUME_继续2');
    expect(events.filter(e => e.type === 'plan_submitted')).toHaveLength(1);
    expect(events.filter(e => e.type === 'error')).toEqual([]);
    expect(pendingAtComplete).toEqual([false, false, false]);
    expect(captures).toHaveLength(4);
    expect(captures[1]).toContain('RESUME_继续1');
    expect(captures[3]).toContain('RESUME_继续2');
    expect(await readFile(manuscript, 'utf8')).toBe('第一章');

    // Simulate loss of Host ownership independently of the handoff fix.
    // The real Pi subprocess has a live model stream, the desktop is idle.
    oldChild = runtimeSession().agent.subprocess;
    const sdkId = runtimeSession().agent.getSessionId();
    oldChild.stdin.write(JSON.stringify({ type: 'prompt', id: 'lost', message: 'ORPHAN', systemPrompt: 'Test' }) + '\n');
    await orphan.promise;
    await manager.sendMessage(sessionId, 'RECOVER_继续');
    expect(events.filter(e => e.type === 'error' || e.type === 'typed_error')).toEqual([]);
    expect(exitedBeforeRetry).toBe(true);
    expect(runtimeSession().agent.getSessionId()).toBe(sdkId);
    expect(captures).toHaveLength(6);
    expect(captures[5]).toContain('Finished 4');
    expect(captures[5]!.match(/RECOVER_继续/g)).toHaveLength(1);
    expect(await readFile(manuscript, 'utf8')).toBe('第一章');
    expect(pendingAtComplete).toEqual([false, false, false, false]);

    // A new command installed after recovery must be loaded on the next
    // idle turn and may finish without entering the provider.
    await mkdir(join(agentDir, 'extensions'), { recursive: true });
    const marker = join(project, 'command-result');
    await writeFile(join(agentDir, 'extensions', 'fixture.ts'), `
      export default pi => pi.registerCommand('fixture', {
        handler: async () => { await Bun.write(${JSON.stringify(marker)}, 'reloaded'); }
      });
    `);
    await manager.sendMessage(sessionId, '/fixture');
    expect(await readFile(marker, 'utf8')).toBe('reloaded');
    expect(captures).toHaveLength(6);

    // Pi 1.7.0 delivers agent_settled before draining input submitted by
    // that event's extension handlers. Both runs belong to this Host turn.
    await writeFile(join(agentDir, 'extensions', 'continue.ts'), `
      export default pi => {
        let once = true;
        pi.on('agent_settled', event => {
          if (once && !event.aborted) {
            once = false;
            pi.sendUserMessage('EXTENSION_CONTINUATION');
          }
        });
      };
    `);
    const extended = manager.sendMessage(sessionId, 'RESUME_扩展');
    const first = await Promise.race([continuation.promise.then(() => 'continuation'), extended.then(() => 'complete')]);
    release.resolve();
    await extended;
    expect(first).toBe('continuation');
    expect(captures).toHaveLength(8);
    expect(captures[7]).toContain('EXTENSION_CONTINUATION');
    expect(events.filter(e => e.type === 'complete')).toHaveLength(6);

    await rm(join(agentDir, 'extensions', 'continue.ts'));
    const stopping = manager.sendMessage(sessionId, 'STOP_ME');
    await stopRequest.promise;
    await Promise.all([manager.cancelProcessing(sessionId), manager.sendMessage(sessionId, 'AFTER_STOP'), stopping]);
    await resumed.promise;
    expect(captures).toHaveLength(10);
    expect(captures[9]!.match(/AFTER_STOP/g)).toHaveLength(1);
    expect(events.filter(e => e.type === 'error' || e.type === 'typed_error')).toEqual([]);
    expect(pendingAtComplete).not.toContain(true);
  } finally {
    try {
      if (sessionId) await manager.cancelProcessing(sessionId);
      await manager.shutdown();
    } finally { server.stop(true); }
  }
}

test('plan handoff stops Pi and a later orphaned run recovers exactly once', () => runScenario('handoff'), 60_000);
test.each(['approve', 'reject', 'send'] as const)('holds the queue for a plan decision and ignores stale 400s: %s',
  scenario => runScenario(scenario), 60_000);
test.each(['extension', 'host', 'watchdog'] as const)('hung tool %s', scenario => runScenario(scenario), 60_000);
test('rewind during a real stop waits for Pi settlement', () => runScenario('rewind'), 60_000);
test.each(['quit', 'crash'] as const)('a turn cut off by %s keeps its model calls', scenario => runScenario(scenario), 60_000);
test.each(['delete', 'exit'] as const)('lifecycle transition during a real stop does not deadlock: %s', scenario => runScenario(scenario), 60_000);
