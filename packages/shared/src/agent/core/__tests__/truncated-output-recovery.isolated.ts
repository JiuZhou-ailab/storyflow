// input: The real Pi subprocess, a loopback provider, and an abort during automatic compaction
// output: Process-restart evidence that a stopped truncated response is restored exactly once
// pos: End-to-end regression for the Storyflow Pi subprocess boundary
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '../../../../../..');

function completion(model: string, text: string, reason: 'stop' | 'length'): Response {
  const chunk = (delta: object, finishReason: string | null) => ({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  return new Response(
    [chunk({ role: 'assistant', content: text }, null), chunk({}, reason)]
      .map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

type Child = ReturnType<typeof Bun.spawn>;

function send(child: Child, message: object): void {
  (child.stdin as { write(value: string): unknown }).write(`${JSON.stringify(message)}\n`);
}

async function readMessages(child: Child, onMessage: (message: any) => void): Promise<void> {
  let buffer = '';
  for await (const bytes of child.stdout as ReadableStream<Uint8Array>) {
    buffer += new TextDecoder().decode(bytes);
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) onMessage(JSON.parse(line));
    }
  }
}

function initMessage(root: string, agentDir: string, sessionPath: string, port: number) {
  return {
    type: 'init',
    apiKey: 'loopback-only',
    model: 'fixture',
    cwd: root,
    workingDirectory: root,
    workspaceRootPath: root,
    sessionId: 'truncated-output-recovery',
    sessionPath,
    plansFolderPath: join(sessionPath, 'plans'),
    agentDir,
    thinkingLevel: 'off',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    customEndpoint: { api: 'openai-completions' as const },
    customModels: [{ id: 'fixture' }],
    piAuth: { provider: 'openai', credential: { type: 'api_key' as const, key: 'loopback-only' } },
  };
}

test('restores stopped truncation through the real subprocess after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'storyflow-truncation-subprocess-'));
  const agentDir = join(root, 'agent');
  const sessionPath = join(root, 'session');
  await mkdir(agentDir);
  await mkdir(sessionPath);
  const requests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.json() as Record<string, unknown>;
      requests.push(body);
      return requests.length === 1
        ? completion(String(body.model), 'VISIBLE-PARTIAL', 'length')
        : completion(String(body.model), 'DONE', 'stop');
    },
  });
  let child: Child | undefined;
  try {
    const run = async (initial: object, afterReady: (child: Child) => void, onEvent: (event: any, child: Child) => boolean): Promise<void> => {
      child = Bun.spawn([process.execPath, join(repo, 'packages/pi-agent-server/src/index.ts')], {
        cwd: root,
        env: { ...process.env, HOME: root, CRAFT_CONFIG_DIR: join(root, 'config'), PI_CODING_AGENT_DIR: agentDir },
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      });
      const current = child;
      const errors = new Response(current.stderr as ReadableStream<Uint8Array>).text();
      send(current, initial);
      const finished = readMessages(current, message => {
        if (message.type === 'ready') afterReady(current);
        if (message.type === 'event' && onEvent(message.event, current)) send(current, { type: 'shutdown' });
      });
      await Promise.race([
        finished,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`subprocess timed out: ${errors}`)), 30_000)),
      ]);
      await current.exited;
      child = undefined;
    };

    let stopped = false;
    await run(
      initMessage(root, agentDir, sessionPath, server.port!),
      current => {
        send(current, {
          type: 'prompt', id: 'first', message: 'Earlier context '.repeat(12_000),
          systemPrompt: 'You are a test assistant.',
        });
      },
      (event, current) => {
        if (event.type === 'compaction_start' && !stopped) {
          stopped = true;
          send(current, { type: 'abort' });
          return false;
        }
        return stopped && event.type === 'agent_settled';
      },
    );
    expect(stopped).toBe(true);

    await run(
      initMessage(root, agentDir, sessionPath, server.port!),
      current => {
        send(current, { type: 'prompt', id: 'second', message: 'Continue after restart', systemPrompt: 'You are a test assistant.' });
      },
      event => event.type === 'agent_settled',
    );
    const body = JSON.stringify(requests.at(-1));
    expect(body.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  } finally {
    if (child) {
      child.kill();
      await child.exited;
    }
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 65_000); // Two subprocess runs, each with a 30-second timeout.
