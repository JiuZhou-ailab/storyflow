// input: Hostile diagnostic records and PiAgent with controllable subprocess fixtures
// output: Proof that the whitelist drops content and that the Host reports process exits and stop sources
// pos: Privacy and lifecycle contract for the diagnostics that hosts persist

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiAgent } from '../pi-agent.ts';
import { AbortReason, type BackendConfig } from '../backend/types.ts';
import {
  sanitizeAgentDiagnostic,
  setAgentDiagnosticSink,
  type AgentDiagnostic,
  type AgentDiagnosticEvent,
} from '../backend/pi/diagnostics.ts';

// Record type: adding an event without covering it here fails the typecheck.
const EVENTS: Record<AgentDiagnosticEvent, true> = {
  model_request: true, model_response: true, model_first_content: true, model_stream_end: true,
  tool_start: true, tool_end: true, retry_start: true, retry_end: true,
  compaction_start: true, compaction_end: true, stop: true,
  subprocess_start: true, subprocess_exit: true, log: true, log_gap: true,
};
const CONTENT = [
  '/Users/alice/novel/chapter-1.md',
  'C:\\Users\\alice\\novel.md',
  'C:/Users/alice/novel.md',
  '../novel/chapter-1.md',
  'chapter-1.md',
  'rm -rf ~/novel',
  'https://example.com/v1?key=abc',
  'Bearer sk-live-1234567890',
  'alice@example.com',
  'arn:aws:bedrock:us-east-1:123456789012:inference-profile/x',
  '她推开门，雨还没停。',
  'line one\nline two',
];

describe('diagnostic whitelist', () => {
  it.each(Object.keys(EVENTS))('%s drops content from every field', event => {
    for (const secret of CONTENT) {
      for (const value of [secret, [secret], { nested: secret }]) {
        // Every field the whitelist asks for, present or future, holds the secret.
        const hostile = new Proxy({ event } as Record<string, unknown>, {
          get: (target, key) => key === 'event' ? target.event : value,
          getOwnPropertyDescriptor: () => ({ value, configurable: true, enumerable: true }),
        });
        const { tool, ...safe } = sanitizeAgentDiagnostic(hostile)!;
        expect(tool === undefined || tool === '[redacted]').toBe(true);
        // A bare `name.ext` is a legal model ID, so model names alone may keep it.
        const text = JSON.stringify(secret === 'chapter-1.md'
          ? { ...safe, requested_model: undefined, effective_model: undefined }
          : safe);
        expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
      }
    }
  });

  it('drops unknown events, unlisted fields and inherited values', () => {
    expect(sanitizeAgentDiagnostic({ event: 'assistant_text', text: 'x' })).toBeUndefined();
    expect(sanitizeAgentDiagnostic({ event: 'toString' })).toBeUndefined();
    expect(sanitizeAgentDiagnostic(null)).toBeUndefined();
    expect(sanitizeAgentDiagnostic({ event: 'tool_start', tool: 'bash', args: { command: 'ls' }, command: 'ls' }))
      .toEqual({ event: 'tool_start', tool: 'bash' });
    expect(sanitizeAgentDiagnostic(Object.create({ event: 'tool_start', tool: 'bash' }))).toEqual({ event: 'tool_start' });
  });

  it('keeps the identifiers needed to read a timeline', () => {
    const record = {
      event: 'model_stream_end', session_id: '261229-quiet-river', turn: 3, origin: 'call_llm', ts: 1_798_502_400_000,
      model_call_id: '0d8f2b1c-5f3a-4b7e-9a55-0c1f6f1f2a3b', attempt: 1, effective_model: 'openai/gpt-5.2:high',
      stop_reason: 'toolUse', outcome: 'completed', output_tokens: 90, reasoning_tokens: 40,
    };
    expect(sanitizeAgentDiagnostic(record)).toEqual(record);
    expect(sanitizeAgentDiagnostic({ event: 'subprocess_exit', exit_code: 3221225477, signal: 'SIGKILL', expected: false }))
      .toEqual({ event: 'subprocess_exit', exit_code: 3221225477, signal: 'SIGKILL', expected: false });
  });
});

const fixtureDir = mkdtempSync(join(tmpdir(), 'pi-diagnostics-'));
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

function createAgent(name: string, source: string): PiAgent {
  const piServer = join(fixtureDir, name);
  if (source) writeFileSync(piServer, source);
  return new PiAgent({
    workspace: { id: 'ws-test', name: 'Test', rootPath: fixtureDir },
    session: { id: 'session-test', workspaceRootPath: fixtureDir, createdAt: 1, lastUsedAt: 1 },
    isHeadless: true,
    runtime: { paths: { piServer, node: process.execPath } },
  } as unknown as BackendConfig);
}

describe('Host lifecycle diagnostics', () => {
  let records: AgentDiagnostic[];
  beforeEach(() => { records = []; setAgentDiagnosticSink(record => records.push(record)); });
  afterEach(() => setAgentDiagnosticSink(undefined));
  const exits = () => records.filter(record => record.event === 'subprocess_exit');
  const waitForExits = async (total: number) => {
    const deadline = Date.now() + 5_000;
    while (exits().length < total && Date.now() < deadline) await Bun.sleep(10);
    expect(exits()).toHaveLength(total);
  };
  const ready = `process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n'); process.stdin.resume();`;

  it('reports a crash as unexpected and a deliberate stop as expected', async () => {
    const crashing = createAgent('crash.js', 'process.exit(3);');
    await crashing.queryLlm({ prompt: 'hi' }).catch(() => {});
    await waitForExits(1);
    expect(exits()[0]).toMatchObject({ session_id: 'session-test', exit_code: 3, expected: false });

    // Exits late, so a replacement has already taken over the generation.
    const slow = createAgent('slow.js', `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 150)); ${ready}`);
    void slow.queryLlm({ prompt: 'hi' }).catch(() => {});
    while (!(slow as any).pendingLlmQueries.size) await Bun.sleep(5);
    await slow.reconnect();
    void slow.queryLlm({ prompt: 'again' }).catch(() => {});
    await waitForExits(2);
    expect(exits()[1]).toMatchObject({ exit_code: 0, expected: true });
    expect((exits()[1] as { uptime_ms: number }).uptime_ms).toBeGreaterThan(0);
    slow.destroy();
    await waitForExits(3);
    expect(records.filter(record => record.event === 'subprocess_start')).toHaveLength(3);
  });

  it('reports a child that never started', async () => {
    const missing = createAgent('missing-binary', '');
    await missing.queryLlm({ prompt: 'hi' }).catch(() => {});
    expect(exits()).toMatchObject([{ expected: false, error_code: 'ENOENT' }]);
    expect(records.some(record => record.event === 'subprocess_start')).toBe(false);
  });

  it('labels child records with the Host session and turn, not with what the child claims', async () => {
    const forged = { event: 'tool_start', tool: 'bash', origin: 'subagent', session_id: 'other', turn: 99 };
    const agent = createAgent('forged.js', `
process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n');
let seen = '';
process.stdin.on('data', chunk => {
  seen += chunk;
  if (!seen.includes('"type":"prompt"')) return;
  process.stdout.write(JSON.stringify({ type: 'diagnostic', record: ${JSON.stringify(forged)} }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'event', event: { type: 'agent_settled' } }) + '\\n');
});`);
    for await (const _ of agent.chat('hi', undefined, { userIteration: 4 })) { /* drain */ }
    expect(records.find(record => record.event === 'tool_start'))
      .toMatchObject({ tool: 'bash', origin: 'subagent', session_id: 'session-test', turn: 4 });
    agent.destroy();
    await waitForExits(1);
  });

  it('records why a turn stopped, including app quit', async () => {
    const agent = createAgent('idle.js', ready);
    for (const reason of Object.values(AbortReason)) agent.forceAbort(reason);
    expect(records.map(record => (record as { source?: string }).source)).toEqual(Object.values(AbortReason));

    records = [];
    await agent.disposeForRestart(AbortReason.AppExit);
    expect(records).toEqual([]);
    (agent as any)._isProcessing = true;
    await agent.disposeForRestart(AbortReason.AppExit);
    expect(records).toMatchObject([{ event: 'stop', source: 'app_exit', session_id: 'session-test' }]);
  });
});
