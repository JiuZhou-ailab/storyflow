// input: Isolated Host data and faults at the shared bootstrap/stop boundary
// output: Regression evidence for data preservation and bounded lifecycle cleanup
// pos: Shared desktop/headless startup acceptance
import { afterAll, expect, mock, test } from 'bun:test'
import * as os from 'node:os'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { connect, createServer } from 'node:net'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const root = mkdtempSync(join(os.tmpdir(), 'storyflow-startup-'))
const configDir = join(root, 'config')
mkdirSync(configDir)
process.env.CRAFT_CONFIG_DIR = configDir
mock.module('node:os', () => ({ ...os, homedir: () => root }))
mock.module('os', () => ({ ...os, homedir: () => root }))
const { bootstrapServer, releaseServerLock } = await import('./headless-start')
const base = {
  serverToken: 'startup-test-token-0123456789', rpcHost: '127.0.0.1', rpcPort: 0,
  bundledAssetsRoot: root,
  createSessionManager: () => ({}), createHandlerDeps: () => ({}),
  registerAllRpcHandlers() {}, initializeSessionManager: async () => {},
  setSessionEventSink() {}, initModelRefreshService: () => ({ startAll() {}, stopAll() {} }),
}
afterAll(() => { releaseServerLock(); rmSync(root, { recursive: true, force: true }) })

test('damaged Host configuration is preserved instead of initialized as an empty registry', async () => {
  const configPath = join(configDir, 'config.json')
  const original = '{"workspaces":[{"id":"important-project"}],"broken":'
  writeFileSync(configPath, original)
  let instance: Awaited<ReturnType<typeof bootstrapServer>> | undefined
  try {
    await expect((async () => { instance = await bootstrapServer(base) })()).rejects.toThrow()
    expect(readFileSync(configPath, 'utf8')).toBe(original)
  } finally {
    await instance?.stop()
    rmSync(configPath, { force: true })
  }
})

test('portable paths survive repeated saves and expand before legacy config repair', async () => {
  const { expandPath, toPortablePath } = await import('@craft-agent/shared/utils')
  expect(toPortablePath('~')).toBe('~')
  const suffix = join('Documents', 'Novel')
  for (const prefix of ['~/', '~\\']) {
    const portable = prefix + suffix
    expect(expandPath(portable)).toBe(join(root, suffix))
    expect(toPortablePath(toPortablePath(portable))).toBe('~/' + suffix)
  }
})

// Allow for cold SessionManager imports in the child process plus real filesystem retry delays.
test.each(['workspace model read', 'host read', 'host replacement then read'])('loads and creates sessions after a Windows sharing violation during %s', (scenario) => {
  const hostBusy = scenario !== 'workspace model read'
  const parent = realpathSync(mkdtempSync(join(root, 'busy-model-')))
  const hostDir = join(parent, 'host')
  const roots = [join(parent, 'busy'), join(parent, 'healthy'), join(parent, 'legacy')] as const
  try {
    mkdirSync(hostDir)
    const workspaces = roots.map((rootPath, i) => {
      const id = 'project-' + i
      const state = join(rootPath, '.craft-agent')
      mkdirSync(state, { recursive: true })
      writeFileSync(join(state, 'config.json'), JSON.stringify({
        id, name: id, slug: id, createdAt: 1, updatedAt: 1,
        defaults: i === 2
          ? { workingDirectory: '~\\legacy' }
          : { model: 'claude-sonnet-4-5-20250929', defaultLlmConnection: 'removed', workingDirectory: i ? '~/healthy' : '~/busy' },
      }))
      return { id, name: id, rootPath, directoryConfigId: id, createdAt: 1 }
    })
    writeFileSync(join(hostDir, 'config.json'), JSON.stringify({
      workspaces, activeWorkspaceId: 'project-0', activeSessionId: null,
      llmConnections: hostBusy ? [{
        slug: 'chatgpt-plus', name: 'ChatGPT Plus', createdAt: 1,
        providerType: 'pi', piAuthProvider: 'openai-codex', authType: 'oauth',
      }] : [],
      defaultLlmConnection: hostBusy ? 'chatgpt-plus' : undefined,
    }))
    const history = join(roots[2], '.craft-agent', 'sessions', 'history')
    mkdirSync(history, { recursive: true })
    writeFileSync(join(history, 'session.jsonl'), JSON.stringify({
      id: 'history', createdAt: 1, lastUsedAt: 1, messageCount: 1, workspaceRootPath: roots[2],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    }) + '\n')

    const transcript = readFileSync(join(history, 'session.jsonl'), 'utf8')
    const run = Bun.spawnSync([process.execPath, '--eval', `
      import { mock } from 'bun:test';
      import * as fs from 'node:fs';
      import * as os from 'node:os';
      import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol';
      import { SessionManager } from '${pathToFileURL(join(import.meta.dir, '../sessions/SessionManager.ts')).href}';
      mock.module('os', () => ({ ...os, homedir: () => ${JSON.stringify(parent)} }));
      const scenario = ${JSON.stringify(scenario)};
      const read = fs.readFileSync;
      const rename = fs.renameSync;
      const busy = ${JSON.stringify(hostBusy ? join(hostDir, 'config.json') : join(roots[0], '.craft-agent', 'config.json'))};
      // Hold the first project through both model and orphaned connection cleanup.
      let failedReads = 0, failedRenames = 0;
      function locked(path) {
        throw Object.assign(new Error('sharing violation'), { code: 'EBUSY', path });
      }
      const faults = {
        ...fs,
        readFileSync(path, ...args) {
          if (path === busy && (scenario !== 'host replacement then read' || failedRenames === 6)
              && failedReads < ${hostBusy ? 1 : 12}) {
            failedReads++;
            locked(path);
          }
          return read(path, ...args);
        },
        renameSync(from, to) {
          if (scenario === 'host replacement then read' && to === busy && failedRenames < 6) {
            if (++failedRenames === 6) {
              // Another writer updates the config while startup is backing off.
              setTimeout(() => {
                const latest = JSON.parse(read(to, 'utf8'));
                fs.writeFileSync(to, JSON.stringify({ ...latest, notificationsEnabled: false }));
              }, 0);
            }
            locked(to);
          }
          return rename(from, to);
        },
      };
      mock.module('node:fs', () => faults);
      mock.module('fs', () => faults);
      const manager = new SessionManager();
      manager.setupConfigWatcher = () => {};
      manager.reinitializeAuth = async () => {};
      await manager.initialize();
      await manager.waitForInit();
      for (const id of ['project-0', 'project-1', 'project-2', FREE_CONVERSATION_WORKSPACE_ID]) {
        await manager.waitForInit(id);
        const created = await manager.createSession(id);
        if (!manager.getSessions(id).some(s => s.id === created.id)) throw new Error(id);
      }
      console.log('BUSY_RESULT=' + JSON.stringify({
        failedReads, failedRenames, restored: manager.getSessions('project-2').some(s => s.id === 'history'),
      }));
      await manager.cleanup();
    `], {
      env: { ...process.env, CRAFT_CONFIG_DIR: hostDir },
      stdout: 'pipe', stderr: 'pipe',
    })
    if (run.exitCode !== 0) throw new Error(run.stderr.toString())
    expect(run.stdout.toString()).toContain('BUSY_RESULT=' + JSON.stringify({
      failedReads: hostBusy ? 1 : 12,
      failedRenames: scenario === 'host replacement then read' ? 6 : 0,
      restored: true,
    }))
    const defaults = roots.map(project => JSON.parse(readFileSync(join(project, '.craft-agent', 'config.json'), 'utf8')).defaults)
    expect(defaults.map(d => d.workingDirectory)).toEqual(['~/busy', '~/healthy', '~/legacy'])
    expect(defaults[0].model).toBe(hostBusy ? 'claude-sonnet-4-6' : 'claude-sonnet-4-5-20250929')
    expect(defaults[1].model).toBe('claude-sonnet-4-6')
    expect(defaults[1].defaultLlmConnection).toBeUndefined()
    expect(readFileSync(join(history, 'session.jsonl'), 'utf8')).toBe(transcript)
    const host = JSON.parse(readFileSync(join(hostDir, 'config.json'), 'utf8'))
    if (scenario === 'host replacement then read') expect(host.notificationsEnabled).toBe(false)
    expect(host.llmConnections.some((c: { slug: string }) => c.slug === 'chatgpt-plus')).toBe(false)
    expect(host.defaultLlmConnection).not.toBe('chatgpt-plus')
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
}, 15_000)

test.each(['CONFIG_BUSY', 'CONFIG_ACCESS', 'CONFIG_INVALID', 'ENOSPC'])('preserves the host config and rejects session initialization on %s', (code) => {
  const hostDir = mkdtempSync(join(root, 'failed-migration-'))
  const path = join(hostDir, 'config.json')
  // Missing llmConnections forces a migration write if the read succeeds.
  const original = code === 'CONFIG_INVALID' ? '{damaged' : '{"workspaces":[],"keep":true}'
  writeFileSync(path, original)
  const run = Bun.spawnSync([process.execPath, '--eval', `
    import { mock } from 'bun:test';
    import * as fs from 'node:fs';
    import { SessionManager } from '${pathToFileURL(join(import.meta.dir, '../sessions/SessionManager.ts')).href}';
    const manager = new SessionManager();
    const host = ${JSON.stringify(path)};
    const code = ${JSON.stringify(code)};
    const read = fs.readFileSync, rename = fs.renameSync;
    let reads = 0, replacements = 0;
    const faults = {
      ...fs,
      readFileSync(path, ...args) {
        if (path === host) {
          reads++;
          if (code === 'CONFIG_BUSY' || code === 'CONFIG_ACCESS') {
            throw Object.assign(new Error('read failure'), { code: code === 'CONFIG_BUSY' ? 'EBUSY' : 'EIO' });
          }
        }
        return read(path, ...args);
      },
      renameSync(from, to) {
        if (to === host) {
          replacements++;
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        return rename(from, to);
      },
    };
    mock.module('node:fs', () => faults);
    mock.module('fs', () => faults);
    const failure = await manager.initialize().catch(error => error);
    if (failure?.code !== code || await manager.waitForInit().catch(error => error) !== failure) {
      throw failure ?? new Error('expected initialization to fail');
    }
    console.log('ATTEMPTS=' + (code === 'ENOSPC' ? replacements : reads));
  `], {
    env: { ...process.env, CRAFT_CONFIG_DIR: hostDir },
    stdout: 'pipe', stderr: 'pipe',
  })
  if (run.exitCode !== 0) throw new Error(run.stderr.toString())
  expect(run.stdout.toString().trim().split('\n').at(-1)).toBe('ATTEMPTS=' + (code === 'CONFIG_BUSY' ? 3 : 1))
  expect(readFileSync(path, 'utf8')).toBe(original)
})

test('optional documentation failure does not prevent a usable Host', async () => {
  mkdirSync(join(root, '.craft-agent'), { recursive: true })
  const docs = join(root, '.craft-agent/docs')
  rmSync(docs, { recursive: true, force: true })
  writeFileSync(docs, 'preserve the blocking file')
  mkdirSync(join(root, 'resources/docs'), { recursive: true })
  writeFileSync(join(root, 'resources/docs/sources.md'), 'optional documentation')
  const instance = await bootstrapServer(base)
  try {
    expect(instance.port).toBeGreaterThan(0)
    expect(readFileSync(docs, 'utf8')).toBe('preserve the blocking file')
  } finally { await instance.stop() }
})

test('handler registration failure leaves no listening service or lease', async () => {
  const reservation = createServer()
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve))
  const port = (reservation.address() as import('node:net').AddressInfo).port
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  await expect(bootstrapServer({ ...base, rpcPort: port, registerAllRpcHandlers() { throw new Error('handler failed') } })).rejects.toThrow('handler failed')
  const listening = await new Promise<boolean>(resolve => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
  expect(listening).toBe(false)
  expect(existsSync(join(configDir, '.server.lease'))).toBe(false)
})

test('stop during initialization is bounded, shared, and retains ownership until writers finish', async () => {
  let finish!: () => void
  const initializing = new Promise<void>(resolve => { finish = resolve })
  let refreshStarted = false
  const instance = await bootstrapServer({ ...base, deferRuntimeInitialization: true, stopTimeoutMs: 30,
    initializeSessionManager: () => initializing,
    initModelRefreshService: () => ({ startAll() { refreshStarted = true } }),
  })
  const ready = instance.startRuntime()
  const stopping = instance.stop()
  expect(instance.stop()).toBe(stopping)
  await expect(stopping).rejects.toMatchObject({ code: 'STOP_TIMEOUT' })
  expect(existsSync(join(configDir, '.server.lease'))).toBe(true)
  finish()
  await ready
  expect(refreshStarted).toBe(false)
  // The test owns no real writers; a production host must exit after timeout.
  releaseServerLock()
})

test('an explicitly selected valid backup restores configuration while preserving damaged bytes', async () => {
  const original = '{damaged'
  const configPath = join(configDir, 'config.json')
  const name = 'config.json.bak-2026-01-01'
  writeFileSync(configPath, original)
  writeFileSync(join(configDir, name), JSON.stringify({ workspaces: [], activeWorkspaceId: null, customHistoricalField: 'keep-me' }))
  const instance = await bootstrapServer({ ...base, restoreConfigBackup: name })
  try {
    expect(JSON.parse(readFileSync(configPath, 'utf8')).customHistoricalField).toBe('keep-me')
    const { readdirSync } = await import('node:fs')
    const preserved = readdirSync(configDir).find(name => name.startsWith('config.json.damaged-'))!
    expect(readFileSync(join(configDir, preserved), 'utf8')).toBe(original)
  } finally { await instance.stop() }
})

test('shutdown rejects late session admission and drains accepted RPC work before releasing ownership', async () => {
  const { SessionManager, setSessionPlatform } = await import('../sessions')
  const { getFreeConversationWorkspace } = await import('@craft-agent/shared/workspaces')
  const { WsRpcClient } = await import('../transport/client')
  mkdirSync(getFreeConversationWorkspace().rootPath, { recursive: true })
  let entered!: () => void, resume!: () => void, cleanupStarted!: () => void
  const requestEntered = new Promise<void>(resolve => { entered = resolve })
  const continueRequest = new Promise<void>(resolve => { resume = resolve })
  const shuttingDown = new Promise<void>(resolve => { cleanupStarted = resolve })
  let lateAdmissionError: unknown
  const instance = await bootstrapServer({ ...base,
    applyPlatformToSubsystems: setSessionPlatform,
    createSessionManager: () => new SessionManager(),
    createHandlerDeps: ({ sessionManager }) => sessionManager,
    registerAllRpcHandlers(server, manager) {
      server.handle('test:late-session', async () => {
        entered()
        await continueRequest
        try { await manager.createSession(getFreeConversationWorkspace().id) }
        catch (error) { lateAdmissionError = error }
      })
    },
    cleanupSessionManager: async (manager, drained) => {
      const closing = manager.shutdown(drained)
      cleanupStarted()
      await closing
    },
  })
  const client = new WsRpcClient(`ws://127.0.0.1:${instance.port}`, { token: base.serverToken, autoReconnect: false })
  const request = client.invoke('test:late-session').catch(() => {})
  await requestEntered
  const stopping = instance.stop()
  await shuttingDown
  expect(existsSync(join(configDir, '.server.lease'))).toBe(true)
  resume()
  try {
    await stopping
    expect(lateAdmissionError).toBeInstanceOf(Error)
    expect((lateAdmissionError as Error).message).toContain('shutting down')
    expect(existsSync(join(configDir, '.server.lease'))).toBe(false)
    const replacement = createServer()
    await new Promise<void>((resolve, reject) => {
      replacement.once('error', reject)
      replacement.listen(instance.port, '127.0.0.1', resolve)
    })
    await new Promise<void>(resolve => replacement.close(() => resolve()))
  } finally { client.destroy(); await request }
})

test('embedded TLS uses the published endpoint and scoped certificate trust', async () => {
  const cert = join(root, 'cert.pem'), key = join(root, 'key.pem')
  const opensslConfig = join(root, 'openssl.cnf')
  writeFileSync(opensslConfig, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-config', opensslConfig], { stdio: 'ignore' })
  const { loadServerTls, localServerEndpoint } = await import('./tls')
  expect(() => loadServerTls(cert, undefined)).toThrow()
  expect(() => loadServerTls(cert, join(root, 'missing-key'))).toThrow()
  const tls = loadServerTls(cert, key)!
  expect(() => localServerEndpoint('192.0.2.1', 1, tls)).toThrow()
  const instance = await bootstrapServer({ ...base, tls, registerAllRpcHandlers(server) { server.handle('test:hello', () => 'encrypted') } })
  const endpoint = localServerEndpoint(instance.host, instance.port, tls)
  try {
    expect(endpoint.url.startsWith('wss://')).toBe(true)
    // Electron uses Node TLS. Running npm ws inside Bun still uses Bun's HTTP
    // client, whose 1.3.14 TLS upgrade behavior differs from the shipped client.
    const clientModule = join(root, 'client.mjs')
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, '../transport/client.ts')], target: 'node' })
    expect(built.success).toBe(true)
    await Bun.write(clientModule, built.outputs[0]!)
    const proc = Bun.spawn(['node', '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { WsRpcClient } from ${JSON.stringify(pathToFileURL(clientModule).href)};
      import NodeWebSocket from ${JSON.stringify(pathToFileURL(join(dirname(require.resolve('ws/package.json')), 'index.js')).href)};
      const endpoint = ${JSON.stringify(endpoint)};
      const client = new WsRpcClient(endpoint.url, { token: ${JSON.stringify(base.serverToken)}, autoReconnect: false,
        webSocketFactory: url => new NodeWebSocket(url, { ca: endpoint.ca, allowPartialTrustChain: true }) });
      try { assert.equal(await client.invoke('test:hello'), 'encrypted'); } finally { client.destroy(); }
      const untrusted = new WsRpcClient(endpoint.url, { token: ${JSON.stringify(base.serverToken)}, autoReconnect: false, connectTimeout: 500,
        webSocketFactory: url => new NodeWebSocket(url) });
      try { await assert.rejects(untrusted.invoke('test:hello')); } finally { untrusted.destroy(); }
    `], { stdout: 'pipe', stderr: 'pipe' })
    // Leave room for cold Node startup on Windows; keep the child deadline
    // below the test budget so cleanup completes before the runner times out.
    const deadline = setTimeout(() => proc.kill(), 15_000)
    try {
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    } finally {
      clearTimeout(deadline)
      if (proc.exitCode === null) { proc.kill(); await proc.exited }
    }
  } finally { await instance.stop() }
}, 30_000)

test('shutdown snapshots drained messages without reviving deletes or losing healthy writes behind a missing transcript', async () => {
  const { SessionManager, createManagedSession } = await import('../sessions/SessionManager')
  const { DEFAULT_TOKEN_USAGE } = await import('../sessions/managed-session')
  const { writeSessionJsonl, getSessionFilePath, loadSession } = await import('@craft-agent/shared/sessions')
  // The persistence queue is process-wide: keep Host shutdown tests isolated
  // from unrelated suites' intentionally failed or abandoned writes.
  for (const missing of [false, true]) {
    const project = join(root, `shutdown-snapshot-${missing}`)
    mkdirSync(project)
    const workspace = { id: 'snapshot-project', slug: 'snapshot-project', name: 'Snapshot', rootPath: project, createdAt: Date.now() }
    const manager = new SessionManager((_id, managed) => managed.workspace)
    const seed = (id: string) => {
      const path = getSessionFilePath(project, id)
      mkdirSync(dirname(path), { recursive: true })
      writeSessionJsonl(path, { id, workspaceRootPath: project, createdAt: Date.now(), lastUsedAt: Date.now(), tokenUsage: DEFAULT_TOKEN_USAGE,
        messages: [{ id: 'before', type: 'user', content: 'before', timestamp: Date.now() }],
      }, project)
      const managed = createManagedSession({ id, createdAt: Date.now() }, workspace)
      ;(manager as any).sessions.set(id, managed)
      return managed
    }
    const cold = seed('cold')
    const external = loadSession(project, 'cold')!
    external.name = 'External rename before watcher notification'
    writeSessionJsonl(getSessionFilePath(project, 'cold'), external, project)
    const metadata = seed('metadata')
    if (missing) rmSync(getSessionFilePath(project, 'metadata'))
    const active = seed('active')
    const deleting = seed('deleting')
    deleting.runtimeState = 'deleting'
    deleting.runtimeEpoch = 7
    await manager.getSession(active.id)
    active.agent = { async disposeForRestart() {
      active.messages.push({ id: 'tail', role: 'assistant', content: 'final result', timestamp: Date.now() })
      ;(manager as any).persistSession(active)
      metadata.name = 'Accepted metadata change'
      ;(manager as any).persistSession(metadata)
    } } as any
    try {
      if (missing) await expect(manager.shutdown()).rejects.toThrow()
      else await manager.shutdown()
      expect(loadSession(project, active.id)?.messages.map(message => message.id)).toEqual(['before', 'tail'])
      expect(cold.messagesLoaded).toBe(false)
      expect(loadSession(project, 'cold')?.name).toBe(external.name)
      if (!missing) {
        const saved = loadSession(project, 'metadata')!
        expect(saved.name).toBe(metadata.name)
        expect(saved.messages.map(message => message.id)).toEqual(['before'])
      }
      expect(deleting.runtimeState).toBe('deleting')
      expect(deleting.runtimeEpoch).toBe(7)
    } finally { manager.cleanup() }
  }
})

test('stop holds ownership until an accepted HTTP handler finishes even after its client disconnects', async () => {
  const { nodeHttpAdapter } = await import('../webui/node-adapter')
  let entered!: () => void, resume!: () => void
  const handling = new Promise<void>(resolve => { entered = resolve })
  const paused = new Promise<void>(resolve => { resume = resolve })
  const written = join(configDir, 'http-write')
  let ownedAtWrite = false
  const instance = await bootstrapServer({ ...base, httpHandler: nodeHttpAdapter(async () => {
    entered()
    await paused
    ownedAtWrite = existsSync(join(configDir, '.server.lease'))
    writeFileSync(written, 'accepted request completed')
    return new Response('ok')
  }) })
  const request = fetch(`http://127.0.0.1:${instance.port}`).catch(() => {})
  await handling
  let stopped = false
  const stopping = instance.stop().then(() => { stopped = true })
  try {
    await Bun.sleep(20)
    expect(stopped).toBe(false)
    expect(existsSync(join(configDir, '.server.lease'))).toBe(true)
  } finally { resume(); await stopping; await request }
  expect(ownedAtWrite).toBe(true)
  expect(readFileSync(written, 'utf8')).toBe('accepted request completed')
  expect(existsSync(join(configDir, '.server.lease'))).toBe(false)
})
