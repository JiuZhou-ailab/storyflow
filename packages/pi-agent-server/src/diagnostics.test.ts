// input: Real agent server process, loopback model provider, and prompts, commands and paths used as canaries
// output: Proof that all three origins report models, tools, retries and compaction without content
// pos: Integration contract for the subprocess half of the diagnostics log

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { sanitizeAgentDiagnostic, type AgentDiagnostic } from '../../shared/src/agent/backend/pi/diagnostics.ts';
import { classifyError, observeSessionDiagnostics, toolTimeoutMs } from './diagnostics.ts';

const root = mkdtempSync(join(tmpdir(), 'storyflow-diagnostics-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('main, subagent and call_llm report their own model calls and tools without content', async () => {
  const requests: string[] = [];
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as any;
    const names: string[] = body.tools?.map((tool: any) => tool.function.name) ?? [];
    const origin = names.includes('subagent') ? 'main' : names.length ? 'subagent' : 'query';
    requests.push(origin);
    if (requests.length === 1) return Response.json({ error: { message: 'CANARY_PROVIDER_ERROR overloaded' } }, { status: 503 });
    const hasResult = body.messages.some((message: any) => message.role === 'tool');
    const calls = hasResult || origin === 'query' ? []
      : origin === 'subagent' ? [['read', { path: join(root, 'CANARY_FILE.txt') }]]
      : [
        ['bash', { command: 'echo CANARY_COMMAND; sleep 20', timeout: 1 }],
        ['subagent', { task: 'CANARY_TASK', capability: 'read_only' }],
        ['mcp__session__call_llm', { prompt: 'CANARY_PROMPT' }],
      ];
    const delta = calls.length
      ? { tool_calls: calls.map(([name, args], index) => ({ index, id: `${origin}-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }
      : { content: 'CANARY_REPLY' };
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17, completion_tokens_details: { reasoning_tokens: 5 } } },
    ];
    return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  } });

  writeFileSync(join(root, 'CANARY_FILE.txt'), 'CANARY_FILE_CONTENT');
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ retry: { baseDelayMs: 1 } }));
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'index.ts')], {
    cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
    env: { ...process.env, CRAFT_CONFIG_DIR: join(root, 'config'), PI_CODING_AGENT_DIR: root },
  });
  const send = (message: object) => { child.stdin.write(`${JSON.stringify(message)}\n`); };
  const records: AgentDiagnostic[] = [];
  try {
    send({ type: 'init', apiKey: 'loopback-only', model: 'fixture', miniModel: 'fixture', cwd: root, agentDir: root,
      thinkingLevel: 'medium', workspaceRootPath: root, workingDirectory: root, sessionId: 'diagnostics', sessionPath: '',
      plansFolderPath: join(root, 'plans'), baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      customEndpoint: { api: 'openai-completions' }, customModels: [{ id: 'fixture', contextWindow: 131072 }],
      piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'loopback-only' } } });
    let buffer = '';
    const decoder = new TextDecoder();
    read: for await (const bytes of child.stdout) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.type === 'diagnostic') records.push(message.record);
        if (message.type === 'ready') {
          send({ type: 'register_tools', tools: [{ name: 'mcp__session__call_llm', description: 'Query a model',
            inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } }] });
          send({ type: 'prompt', id: 'turn', message: 'CANARY_MESSAGE', systemPrompt: '' });
        }
        if (message.type === 'pre_tool_use_request') send({ type: 'pre_tool_use_response', requestId: message.requestId, action: 'allow' });
        // A title or summary query sent by the Host is neither the turn nor call_llm.
        if (message.type === 'event' && message.event.type === 'agent_settled') send({ type: 'llm_query', id: 'title', request: { prompt: 'CANARY_TITLE' } });
        if (message.type === 'llm_query_result') break read;
      }
    }
  } finally {
    child.kill();
    await child.exited;
    provider.stop(true);
  }

  const of = <Event extends AgentDiagnostic['event']>(event: Event) =>
    records.filter((record): record is Extract<AgentDiagnostic, { event: Event }> => record.event === event);
  expect(of('model_stream_end').map(record => record.origin).sort()).toEqual(['call_llm', 'internal', 'main', 'main', 'main', 'subagent', 'subagent']);

  // The failed attempt and its retry share one call ID.
  const [failed, retried] = of('model_stream_end').filter(record => record.origin === 'main');
  expect(failed).toMatchObject({ attempt: 0, stop_reason: 'error', outcome: 'error', error_code: 'service_error' });
  expect(retried).toMatchObject({ attempt: 1, model_call_id: failed!.model_call_id, stop_reason: 'toolUse', effective_model: 'fixture',
    input_tokens: 10, output_tokens: 7, reasoning_tokens: 5 });
  expect(of('model_first_content').length).toBeGreaterThan(0);
  expect(of('model_response').filter(record => record.origin === 'main').map(record => record.http_status)).toEqual([503, 200, 200]);
  expect(of('retry_start')).toMatchObject([{ origin: 'main', target: 'model', attempt: 1, error_code: 'service_error' }]);
  expect(of('retry_start')[0]!.delay_ms).toBeGreaterThanOrEqual(0);
  expect(of('retry_end')).toMatchObject([{ origin: 'main', attempt: 1, success: true }]);

  const ended = Object.fromEntries(of('tool_end').map(record => [record.tool, record]));
  expect(Object.keys(ended).sort()).toEqual(['bash', 'mcp__session__call_llm', 'read', 'subagent']);
  expect(ended.bash).toMatchObject({ origin: 'main', tool_call_id: 'main-0', status: 'error', timeout_ms: 1000, timed_out: true });
  expect(ended.bash!.duration_ms!).toBeGreaterThanOrEqual(990);
  expect(ended.mcp__session__call_llm).toMatchObject({ status: 'completed', timeout_ms: 120_000, timed_out: false });
  expect(ended.read).toMatchObject({ origin: 'subagent', status: 'completed' });
  expect(ended.subagent!.timed_out).toBeUndefined();
  expect(of('tool_start').map(record => record.tool_call_id).sort()).toEqual(of('tool_end').map(record => record.tool_call_id).sort());

  for (const record of records) {
    // Everything the subprocess emits is already on the whitelist, so nothing is lost at the Host.
    const { ts, ...safe } = sanitizeAgentDiagnostic(record)!;
    expect({ ...safe, ts }).toEqual(JSON.parse(JSON.stringify(record)));
  }
  expect(JSON.stringify(records)).not.toMatch(/CANARY|sleep|loopback-only/);
  expect(JSON.stringify(records)).not.toContain(root);
}, 60_000);

test('compaction and summary retries report outcomes, never error text', () => {
  let listener!: (event: AgentSessionEvent) => void;
  const records: AgentDiagnostic[] = [];
  observeSessionDiagnostics({ subscribe: (next: typeof listener) => { listener = next; return () => {}; } } as unknown as AgentSession, record => records.push(record));
  const errorMessage = '429 rate limit CANARY';
  listener({ type: 'compaction_start', reason: 'overflow' });
  listener({ type: 'summarization_retry_scheduled', attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage });
  listener({ type: 'summarization_retry_finished' });
  listener({ type: 'compaction_end', reason: 'overflow', result: undefined, aborted: false, willRetry: false, errorMessage });
  listener({ type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false });
  expect(records).toEqual([
    { event: 'compaction_start', reason: 'overflow' },
    { event: 'retry_start', target: 'summary', attempt: 2, max_attempts: 3, delay_ms: 4000, error_code: 'rate_limited' },
    { event: 'retry_end', target: 'summary' },
    { event: 'compaction_end', reason: 'overflow', outcome: 'error', will_retry: false, error_code: 'rate_limited' },
    { event: 'compaction_end', reason: 'manual', outcome: 'aborted', will_retry: false, error_code: undefined },
  ]);
});

test('tool limits match the code that enforces them', () => {
  expect(toolTimeoutMs('bash', { timeout: 300 })).toBe(300_000);
  expect(toolTimeoutMs('bash', {})).toBe(300_000);
  expect(toolTimeoutMs('bash', { timeout: 7200 })).toBe(3_600_000);
  expect(toolTimeoutMs('bash', { timeout: 0 })).toBeUndefined();
  expect(toolTimeoutMs('web_fetch', {})).toBe(30_000);
  expect(toolTimeoutMs('web_scrape', {})).toBe(75_000);
  expect(toolTimeoutMs('web_search', {})).toBe(40_000);
  expect(toolTimeoutMs('mcp__session__call_llm', { longOutput: true })).toBe(300_000);
  expect(toolTimeoutMs('mcp__linear__list_issues', {})).toBe(60_000);
  expect(toolTimeoutMs('mcp__session__SubmitPlan', {})).toBeUndefined();
  expect(toolTimeoutMs('read', {})).toBeUndefined();
  expect(classifyError(undefined)).toBeUndefined();
});
