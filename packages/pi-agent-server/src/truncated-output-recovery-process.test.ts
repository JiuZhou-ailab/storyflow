// input: The Pi server subprocess, a loopback provider, and an interrupted compaction
// output: Recovery of truncated text after graceful and forced process termination
// pos: Process-boundary regression for truncated-output-recovery

import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type Child = ReturnType<typeof Bun.spawn>;
type Event = { type?: string };
type Request = { model?: string };

const repo = resolve(import.meta.dir, '../../..');

function send(child: Child, message: object): void {
  (child.stdin as { write(value: string): unknown }).write(`${JSON.stringify(message)}\n`);
}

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

function initMessage(root: string, agentDir: string, sessionPath: string, port: number) {
  return {
    type: 'init',
    apiKey: '{{SECRET_x}}',
    model: 'fixture',
    cwd: root,
    workingDirectory: root,
    workspaceRootPath: root,
    agentDir,
    sessionId: 'issue-645',
    sessionPath,
    plansFolderPath: join(sessionPath, 'plans'),
    thinkingLevel: 'off',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    customEndpoint: { api: 'openai-completions' },
    customModels: [{ id: 'fixture' }],
    piAuth: { provider: 'openai', credential: { type: 'api_key', key: '{{SECRET_x}}' } },
  };
}

async function runChild(
  root: string,
  agentDir: string,
  sessionPath: string,
  port: number,
  prompt: string,
  stop: (event: Event, child: Child) => boolean | Promise<boolean>,
): Promise<void> {
  const child = Bun.spawn([process.execPath, join(repo, 'packages/pi-agent-server/src/index.ts')], {
    cwd: root,
    env: { ...process.env, HOME: root, CRAFT_CONFIG_DIR: join(root, 'config'), PI_CODING_AGENT_DIR: agentDir },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  const stderr = new Response(child.stderr as ReadableStream<Uint8Array>).text();
  send(child, initMessage(root, agentDir, sessionPath, port));
  let buffer = '';
  const read = (async () => {
    for await (const bytes of child.stdout as ReadableStream<Uint8Array>) {
      buffer += new TextDecoder().decode(bytes);
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { type?: string; event?: Event };
        if (message.type === 'ready') {
          send(child, { type: 'prompt', id: 'turn', message: prompt, systemPrompt: 'You are a test assistant.' });
        }
        if (message.type === 'event' && message.event && await stop(message.event, child)) return;
      }
    }
  })();
  try {
    await Promise.race([
      read,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`subprocess timed out\n${stderr}`)), 15_000)),
    ]);
  } finally {
    await child.exited;
  }
}

async function exercise(mode: 'graceful' | 'forced'): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), `storyflow-645-${mode}-`));
  const agentDir = join(root, 'agent');
  const sessionPath = join(root, 'session');
  await mkdir(agentDir);
  await mkdir(sessionPath);
  const requests: Request[] = [];
  let resolveSummaryRequest: (() => void) | undefined;
  const summaryRequestReceived = new Promise<void>(resolve => { resolveSummaryRequest = resolve; });
  const provider = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.json() as Request;
      requests.push(body);
      if (requests.length === 1) return completion(body.model ?? 'fixture', 'VISIBLE-PARTIAL', 'length');
      if (requests.length === 2) {
        resolveSummaryRequest?.();
        // The process is terminated while this summary request is still pending.
        await new Promise(resolveDelay => setTimeout(resolveDelay, 1_000));
        return completion(body.model ?? 'fixture', 'SUMMARY', 'stop');
      }
      return completion(body.model ?? 'fixture', 'DONE', 'stop');
    },
  });
  try {
    let compactionStarted = false;
    await runChild(root, agentDir, sessionPath, provider.port, 'Earlier context '.repeat(12_000), async (event, child) => {
      if (event.type !== 'compaction_start' || compactionStarted) return false;
      compactionStarted = true;
      // Ensure the termination happens after the summary request is in flight.
      await summaryRequestReceived;
      if (mode === 'graceful') send(child, { type: 'shutdown' });
      else child.kill();
      return true;
    });
    expect(compactionStarted).toBe(true);

    for (const prompt of ['AFTER-REOPEN', 'NEXT-ASK']) {
      await runChild(root, agentDir, sessionPath, provider.port, prompt, (event, child) => {
        if (event.type !== 'agent_settled') return false;
        send(child, { type: 'shutdown' });
        return true;
      });
    }

    const bodies = requests.slice(2).map(request => JSON.stringify(request));
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect(body.match(/VISIBLE-PARTIAL/g)).toHaveLength(1);
  } finally {
    provider.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

test.each(['graceful', 'forced'] as const)('preserves truncation after %s process termination', async mode => {
  await exercise(mode);
}, 60_000);
