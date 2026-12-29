// input: Built Electron app, isolated Project, and a loopback model whose replies this script advances step by step
// output: Assertions and optional screenshots for every execution state shown while a turn runs
// pos: Desktop acceptance check from Pi events through the Host to the processing indicator

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, evalOn, callOn, sleep, waitFor, type LaunchedApp } from '../perf/launch'
import { rendererLanguage } from './renderer-language'

const temporaryDir = join(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(), 'tmp')
mkdirSync(temporaryDir, { recursive: true })
const fixture = realpathSync(mkdtempSync(join(temporaryDir, 'turn-activity-')))
const connection = 'turn-activity-fixture'
const AUXILIARY = 'AUXILIARY-CALL'
const SUBTASK = 'SUBTASK-CALL'
let app: LaunchedApp | undefined

/** A model request that stays open until the script answers it. */
class ModelCall {
  private readonly response = Promise.withResolvers<Response>()
  private stream?: ReadableStreamDefaultController<Uint8Array>
  readonly answered = this.response.promise
  constructor(readonly text: string, private readonly model: string) {}

  fail(status: number): void {
    this.response.resolve(Response.json({ error: { message: 'Service temporarily unavailable' } }, { status }))
  }
  /** Response headers and the role chunk, without any content. */
  connect(): this {
    this.response.resolve(new Response(new ReadableStream<Uint8Array>({ start: stream => { this.stream = stream } }), {
      headers: { 'content-type': 'text/event-stream' },
    }))
    return this.send({ role: 'assistant' })
  }
  send(delta: object, finish_reason: string | null = null): this {
    const chunk = { id: connection, model: this.model, choices: [{ index: 0, delta, finish_reason }] }
    this.stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`))
    return this
  }
  tools(...calls: Array<[name: string, input: object]>): void {
    this.send({ tool_calls: calls.map(([name, input], index) => ({
      index, id: `call_${crypto.randomUUID()}`, type: 'function', function: { name, arguments: JSON.stringify(input) },
    })) })
    this.finish('tool_calls')
  }
  finish(reason = 'stop'): void {
    this.send({}, reason)
    this.stream!.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
    this.stream!.close()
  }
}

const arrived: ModelCall[] = []
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  if (!new URL(request.url).pathname.endsWith('/chat/completions')) return new Response(null, { status: 404 })
  const body = await request.json() as { model: string; messages: unknown[]; tools?: Array<{ function?: { name?: string } }> }
  const text = JSON.stringify(body.messages)
  const call = new ModelCall(text, body.model)
  const isChat = body.tools?.some(tool => tool.function?.name === 'bash')
  const isScripted = isChat || /AUXILIARY-CALL|SUBTASK-CALL/.test(JSON.stringify(body.messages.slice(-1))) || text.includes('context summarization assistant')
  if (isScripted) arrived.push(call)
  else call.connect().send({ content: 'Fixture' }).finish() // Titles and draft suggestions.
  return call.answered
} })
/** The Agent process that the app started. */
function agentProcess(appPid: number): number {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).trim().split('\n').map(line => {
    const [, pid, parent, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)!
    return { pid: Number(pid), parent: Number(parent), command: command! }
  })
  const family = new Set([appPid])
  for (let size = 0; size !== family.size;) { size = family.size; for (const row of rows) if (family.has(row.parent)) family.add(row.pid) }
  const agents = rows.filter(row => family.has(row.pid) && row.command.includes('pi-agent-server'))
  assert.equal(agents.length, 1, `one Agent process expected, found: ${agents.map(row => row.command).join('; ')}`)
  return agents[0]!.pid
}
async function nextCall(label: string): Promise<ModelCall> {
  for (let i = 0; i < 600; i++) {
    const call = arrived.shift()
    if (call) return call
    await sleep(50)
  }
  throw new Error(`The model received no request for: ${label}`)
}

try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const workspace = config.workspaces[0]
  config.llmConnections = [{
    slug: connection, name: 'Turn activity fixture', providerType: 'pi_compat',
    baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection],
    defaultModel: connection, customEndpoint: { api: 'openai-completions' }, createdAt: Date.now(),
  }]
  config.defaultLlmConnection = connection
  writeFileSync(configPath, JSON.stringify(config))
  app = await launchApp(fixture)
  const live = app
  const { t, literal } = await rendererLanguage(live)
  const sessionId = await callOn<string>(live, `async function(workspaceId, rootPath, connection) {
    await window.electronAPI.switchWorkspace(workspaceId);
    const session = await window.electronAPI.createSession(workspaceId, {
      name: 'Turn activity', permissionMode: 'allow-all', workingDirectory: rootPath, llmConnection: connection, model: connection,
    });
    const url = new URL(location.href);
    url.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + session.id }).toString();
    setTimeout(() => { location.href = url.href; }, 0);
    return session.id;
  }`, [workspace.id, workspace.rootPath, connection])
  await waitFor(live, `document.querySelector('[data-tutorial="chat-input"][contenteditable="true"]') && !document.querySelector('.z-splash')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b => /继续使用|Continue/.test(b.textContent))?.click()`)
  await waitFor(live, `!document.querySelector('[role="dialog"]')`)
  // The page clock can be moved ahead to reach stall thresholds without waiting for them.
  await evalOn(live, `(() => { const now = Date.now.bind(Date); window.__ahead = 0; Date.now = () => now() + window.__ahead })()`)
  const ahead = (ms: number) => evalOn(live, `window.__ahead = ${ms}`)

  const indicator = `document.querySelector('[data-testid="processing-indicator"]')`
  // The screen reader copy changes at once, so read the rows that are painted, after their crossfade.
  const rows = `[...(${indicator}?.querySelectorAll(':scope > [aria-hidden]') ?? [])].map(row => row.innerText).join(' | ').replace(/\\s+/g, ' ')`
  const visible = () => evalOn<string>(live, rows)
  const seen: string[] = []
  const shots = process.env.CRAFT_E2E_SCREENSHOTS
  /** Wait for a state, then record it. `readFor` lets its timer run first. */
  const shows = async (name: string, parts: string[], readFor = 0) => {
    await waitFor(live, `${JSON.stringify(parts)}.every(part => ${rows}.includes(part))`, 20_000, `${name}: ${parts.join(', ')}`)
      .catch(async error => { throw new Error(`${error.message}; showing: ${await visible()}`) })
    // The transcript fades out towards its bottom edge, and the row must stay above that.
    await waitFor(live, `${indicator}.closest('[data-radix-scroll-area-viewport]').getBoundingClientRect().bottom - ${indicator}.getBoundingClientRect().bottom >= 24`, 5_000, `${name}: the row is clear of the bottom fade`)
    await sleep(readFor)
    const row = await visible()
    for (const part of parts) assert.ok(row.includes(part), `${name} should still show "${part}", got "${row}"`)
    seen.push(name)
    console.log(`${name.padEnd(18)} ${row}`)
    if (!shots) return
    const clip = await evalOn<{ x: number; y: number; width: number; height: number }>(live, `(() => {
      const r = ${indicator}.getBoundingClientRect(); return { x: r.left, y: r.top - 6, width: Math.min(r.width, 640), height: r.height + 12 }
    })()`)
    const shot = await live.cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 2 } }, live.sid)
    writeFileSync(join(shots, `${String(seen.length).padStart(2, '0')}-${name}.png`), Buffer.from(shot.data, 'base64'))
  }
  const captureWindow = async (name: string) => {
    if (!shots) return
    for (const theme of ['light', 'dark']) {
      await live.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] }, live.sid)
      await sleep(300)
      const shot = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
      writeFileSync(join(shots, `window-${name}-${theme}.png`), Buffer.from(shot.data, 'base64'))
    }
    await live.cdp.send('Emulation.setEmulatedMedia', { features: [] }, live.sid)
  }
  const label = (key: string, params?: Record<string, string | number>) => t(`chat.turnActivity.${key}`, params ?? {})
  const send = (text: string) => callOn(live, `async function(id, text) { await window.electronAPI.sendMessage(id, text) }`, [sessionId, text])
  const settled = () => waitFor(live, `!${indicator}`, 20_000, 'the indicator leaves with the turn')

  // One turn through the model phases, tools, a failed request and its recovery.
  await send('Write a summary and check it')
  let call = await nextCall('first request')
  await shows('waiting', [label('waiting')], 3_000)
  await captureWindow('waiting')
  call.connect()
  await shows('connected', [label('connected')], 2_000)
  call.send({ reasoning_content: 'Looking at the project first.' })
  await shows('thinking', [label('thinking')], 2_000)
  call.send({ content: 'I will write the summary.' })
  await shows('responding', [label('responding')], 1_500)
  const file = join(workspace.rootPath, 'turn-activity.md')
  const input = JSON.stringify({ path: 'turn-activity.md', content: '# Summary\n' })
  const writeCall = (args: string, first = false) => ({ tool_calls: [{
    index: 0, ...(first && { id: 'call_write', type: 'function' }), function: { ...(first && { name: 'write' }), arguments: args },
  }] })
  call.send(writeCall(input.slice(0, 20), true))
  await shows('preparing-write', [label('preparingWrite')], 2_000)
  call.send(writeCall(input.slice(20))).finish('tool_calls')
  // The write itself is instant. It still stays readable for a moment.
  await shows('writing', [label('runningWrite')], 250)
  assert.equal(readFileSync(file, 'utf8'), '# Summary\n')

  call = await nextCall('request after the write')
  call.connect().tools(['bash', { command: 'sleep 5' }], ['bash', { command: 'sleep 4' }])
  await shows('command', [label('runningCommand'), label('moreTools', { number: 1 })], 2_500)
  await captureWindow('command')

  call = await nextCall('request after the commands')
  call.fail(503)
  await shows('retry-waiting', [label('retryIn', { duration: '|', attempt: 1, maxAttempts: 3 }).split('|')[0]!, '1/3'], 250)
  await captureWindow('retry')
  call = await nextCall('retried request')
  await shows('retrying', [label('retrying', { attempt: 1, maxAttempts: 3 })], 500)
  call.connect().send({ content: 'Recovered. ' })
  await shows('retry-recovered', [label('responding')], 1_500)
  assert.ok(!(await visible()).includes('1/3'), 'no retry text after the model answered again')
  call.send({ content: 'Everything is in place.' }).finish()
  await settled()

  await send('Ask the auxiliary model, then a subtask')
  call = await nextCall('auxiliary request')
  call.connect().tools(['mcp__session__call_llm', { prompt: AUXILIARY }])
  const auxiliary = await nextCall('call_llm')
  assert.ok(auxiliary.text.includes(AUXILIARY))
  await shows('call-llm', [label('runningModelCall')], 2_000)
  auxiliary.connect().send({ content: 'Fine.' }).finish()
  call = await nextCall('subtask request')
  call.connect().tools(['subagent', { task: SUBTASK, capability: 'workspace_write' }])
  let subtask = await nextCall('subagent')
  assert.ok(subtask.text.includes(SUBTASK))
  const subtaskStep = (step: number) => [label('runningSubagent'), t('chat.subagent.step', { step })]
  await shows('subagent', subtaskStep(1), 2_000)
  subtask.connect().tools(['write', { path: 'subtask.md', content: '# Notes\n' }])
  subtask = await nextCall('subagent after its write')
  subtask.connect().tools(['bash', { command: 'sleep 5' }])
  const filesWritten = t('chat.subagent.filesWritten', { count: 1 })
  await shows('subagent-progress', [...subtaskStep(2), 'Bash', filesWritten], 2_500)
  await captureWindow('subagent')
  subtask = await nextCall('subagent after its command')
  await shows('subagent-next-step', [...subtaskStep(3), filesWritten], 500)
  assert.ok(!(await visible()).includes('Bash'), 'a finished child tool is no longer named')
  await ahead(5 * 60_000)
  await shows('subagent-silent', [...subtaskStep(3), label('hintSubagentSilent')], 1_200)
  await ahead(0)
  subtask.connect().send({ content: 'Checked.' }).finish()
  call = await nextCall('request after the subtask')
  call.connect().send({ content: 'Both agree.' }).finish()
  await settled()

  // Stall hints, each at its own threshold.
  await send('Take your time')
  call = await nextCall('slow request')
  await shows('before-threshold', [label('waiting')], 1_200)
  await ahead(30_000)
  await shows('response-slow', [label('waiting'), label('hintResponseSlow')], 1_200)
  await ahead(90_000)
  await shows('response-very-slow', [label('waiting'), label('hintResponseVerySlow')], 1_200)
  await captureWindow('very-slow')
  await ahead(0)
  call.connect().send({ content: 'One moment' })
  await shows('responding-again', [label('responding')], 1_200)
  await ahead(60_000)
  await shows('output-interrupted', [label('responding'), label('hintOutputInterrupted')], 1_200)
  await ahead(0)
  call.tools(['bash', { command: 'sleep 6' }])
  await shows('command-running', [label('runningCommand')], 1_200)
  await ahead(5 * 60_000)
  await shows('command-silent', [label('runningCommand'), label('hintCommandSilent')], 1_200)
  await ahead(0)
  call = await nextCall('request after the silent command')
  call.connect().send({ content: 'Done.' }).finish()
  await settled()

  await callOn(live, `async function(id) { await window.electronAPI.sessionCommand(id, { type: 'setPermissionMode', mode: 'ask' }) }`, [sessionId])
  await send('Run something that needs permission')
  call = await nextCall('permission request')
  call.connect().tools(['bash', { command: 'touch needs-permission && sleep 30' }])
  await waitFor(live, `document.querySelector('[data-tutorial="permission-banner"]')`, 20_000, 'permission prompt')
  await shows('awaiting-user', [label('awaitingUser')], 2_000)
  await captureWindow('awaiting-user')
  // Structured input also renders an inert height-measurement copy.
  await evalOn(live, `document.querySelector('.input-container [data-tutorial="permission-allow-button"]').click()`)
  await shows('command-allowed', [label('runningCommand')], 1_000)

  // A stop usually settles within a few frames. Pausing the Agent process keeps it open long enough to check.
  const agent = agentProcess(live.proc.pid!)
  process.kill(agent, 'SIGSTOP')
  try {
    await evalOn(live, `document.querySelector('button[aria-label=${literal('chat.stopResponse')}]').click()`)
    await shows('stopping', [label('stopping')], 1_500)
  } finally {
    process.kill(agent, 'SIGCONT')
  }
  await settled()

  // Pi keeps the latest 20,000 tokens, so only a longer session can be compacted.
  await send('Long context. '.repeat(8_000))
  call = await nextCall('long message')
  call.connect().send({ content: 'Noted.' }).finish()
  await settled()
  await send('/compact')
  call = await nextCall('compaction summary')
  await shows('compacting', [label('compacting')], 2_000)
  call.connect().send({ content: 'Summary of the work so far.' }).finish()
  await settled()

  const sessionsDir = join(workspace.rootPath, '.craft-agent', 'sessions')
  const stored = readdirSync(sessionsDir, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.jsonl'))
  assert.ok(stored.length > 0)
  for (const name of stored) assert.ok(!readFileSync(join(sessionsDir, name), 'utf8').includes('turnActivity'), `${name} contains live activity`)
  console.log(`PASS: ${seen.length} states shown, retry text cleared, nothing stored`)
} catch (error) {
  console.error(app?.processLines.slice(-25).join('\n'))
  throw error
} finally {
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
