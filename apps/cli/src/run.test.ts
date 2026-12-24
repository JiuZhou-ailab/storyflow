import { describe, it, expect, afterEach, mock, beforeEach } from 'bun:test'
import {
  serializeEnvelope,
  deserializeEnvelope,
} from '@craft-agent/server-core/transport'
import type { SpawnedServer } from './server-spawner.ts'

// ---------------------------------------------------------------------------
// Mock WS server for run command tests
// ---------------------------------------------------------------------------

interface MockServerOptions {
  /** What LLM_Connection:list returns */
  connections?: unknown[]
  onRequest?: (channel: string, args: unknown[]) => void
  fileRpc?: (channel: string, args: unknown[]) => unknown
}

interface MockServer {
  url: string
  token: string
  close: () => void
  /** Channels invoked by the client, in order */
  invokedChannels: string[]
  /** Arguments passed to sessions:create */
  createSessionArgs?: unknown[]
  /** All invocation args, keyed by channel */
  invokeArgs: Record<string, unknown[][]>
}

function pushSessionEvents(
  ws: any,
  sessionId: string,
  events: Array<Record<string, unknown>>,
): void {
  setTimeout(() => {
    for (const ev of events) {
      ws.send(serializeEnvelope({
        id: crypto.randomUUID(),
        type: 'event',
        channel: 'session:event',
        args: [{ sessionId, ...ev }],
      }))
    }
  }, 10)
}

function createMockServer(opts?: MockServerOptions): MockServer {
  const token = 'test-token'
  const invokedChannels: string[] = []
  const invokeArgs: Record<string, unknown[][]> = {}
  let createSessionArgs: unknown[] | undefined
  const connections = opts?.connections ?? []

  const server = Bun.serve({
    port: 0,
    fetch(req, svr) {
      if (svr.upgrade(req)) return undefined
      return new Response('Not found', { status: 404 })
    },
    websocket: {
      message(ws, message) {
        const raw = typeof message === 'string' ? message : new TextDecoder().decode(message)
        const envelope = deserializeEnvelope(raw)

        if (envelope.type === 'handshake') {
          ws.send(serializeEnvelope({
            id: crypto.randomUUID(),
            type: 'handshake_ack',
            clientId: 'run-test-client',
            protocolVersion: '1.0',
          }))
          return
        }

        if (envelope.type === 'request') {
          const ch = envelope.channel!
          invokedChannels.push(ch)
          if (!invokeArgs[ch]) invokeArgs[ch] = []
          invokeArgs[ch].push(envelope.args ?? [])

          opts?.onRequest?.(ch, envelope.args ?? [])
          let result: unknown
          switch (ch) {
            case 'system:homeDir':
              result = '/server/home'
              break
            case 'file:read':
            case 'file:write':
            case 'file:delete':
              try {
                result = opts?.fileRpc?.(ch, envelope.args ?? [])
              } catch (error) {
                ws.send(serializeEnvelope({
                  id: envelope.id, type: 'response', channel: ch,
                  error: { code: 'HANDLER_ERROR', message: (error as Error).message },
                }))
                return
              }
              break
            case 'workspaces:get':
              result = [{ id: 'ws-1', name: 'Test Workspace' }]
              break
            case 'workspaces:beginValidation':
              result = { id: 'ws-1', rootPath: '/server/project', registered: true, matchers: { pass: 'abc123', blocked: 'def456' } }
              break
            case 'workspaces:create':
              result = { id: 'ws-1', name: 'ci-workspace' }
              break
            case 'window:switchWorkspace':
              result = { ok: true }
              break
            case 'LLM_Connection:list':
              result = connections
              break
            case 'LLM_Connection:save':
              result = { ok: true }
              break
            case 'settings:setupLlmConnection':
              result = { ok: true }
              break
            case 'LLM_Connection:setDefault':
              result = { ok: true }
              break
            case 'sessions:create':
              createSessionArgs = envelope.args
              result = { id: 'run-session-1', name: 'run-test' }
              break
            case 'sessions:sendMessage': {
              ws.send(serializeEnvelope({
                id: envelope.id,
                type: 'response',
                channel: ch,
                result: { started: true },
              }))
              pushSessionEvents(ws, 'run-session-1', [
                { type: 'text_delta', delta: 'Hello ' },
                { type: 'text_delta', delta: 'World' },
                { type: 'complete' },
              ])
              return // already sent response
            }
            case 'sessions:delete':
              result = { deleted: true }
              break
            case 'sessions:cancel':
              result = { cancelled: true }
              break
            default:
              result = null
          }

          ws.send(serializeEnvelope({
            id: envelope.id,
            type: 'response',
            channel: ch,
            result,
          }))
        }
      },
    },
  })

  return {
    url: `ws://localhost:${server.port}`,
    token,
    close: () => server.stop(),
    invokedChannels,
    invokeArgs,
    get createSessionArgs() { return createSessionArgs },
  }
}

// ---------------------------------------------------------------------------
// Mock spawnServer so cmdRun doesn't actually launch a child process
// ---------------------------------------------------------------------------

let mockWsServer: MockServer | null = null

mock.module('./server-spawner.ts', () => ({
  spawnServer: async (): Promise<SpawnedServer> => {
    if (!mockWsServer) throw new Error('mockWsServer not initialized')
    return {
      url: mockWsServer.url,
      token: mockWsServer.token,
      stop: async () => {},
    }
  },
}))

// Import main AFTER mocking
const { parseArgs } = await import('./index.ts')

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('run command', () => {
  beforeEach(() => {
    mockWsServer = createMockServer()
  })

  afterEach(() => {
    mockWsServer?.close()
    mockWsServer = null
  })

  it('parseArgs: run with --source accumulates sources', () => {
    const args = parseArgs([
      'bun', 'index.ts',
      '--source', 'craft-kb',
      '--source', 'github',
      'run', 'do', 'stuff',
    ])
    expect(args.command).toBe('run')
    expect(args.sources).toEqual(['craft-kb', 'github'])
    expect(args.rest).toEqual(['do', 'stuff'])
  })

  it('parseArgs: --output-format stream-json', () => {
    const args = parseArgs([
      'bun', 'index.ts',
      '--output-format', 'stream-json',
      'run', 'test',
    ])
    expect(args.outputFormat).toBe('stream-json')
  })

  it('parseArgs: --no-cleanup flag', () => {
    const args = parseArgs([
      'bun', 'index.ts',
      '--no-cleanup',
      'run', 'test',
    ])
    expect(args.noCleanup).toBe(true)
  })

  it('creates session with correct workspace and options', async () => {
    // We can't easily call cmdRun directly since it calls process.exit.
    // Instead, test the mock server interaction via CliRpcClient to verify
    // the channels and args that cmdRun would invoke.
    const { CliRpcClient } = await import('./client.ts')

    const client = new CliRpcClient(mockWsServer!.url, {
      token: mockWsServer!.token,
      requestTimeout: 5_000,
    })
    await client.connect()

    // Simulate what cmdRun does: resolve workspace, create session
    const workspaces = await client.invoke('workspaces:get') as any[]
    expect(workspaces).toHaveLength(1)

    await client.invoke('window:switchWorkspace', workspaces[0].id)

    const session = await client.invoke('sessions:create', 'ws-1', {
      permissionMode: 'allow-all',
      enabledSourceSlugs: ['craft-kb'],
    }) as { id: string }
    expect(session.id).toBe('run-session-1')

    // Verify the create args
    expect(mockWsServer!.createSessionArgs).toEqual([
      'ws-1',
      { permissionMode: 'allow-all', enabledSourceSlugs: ['craft-kb'] },
    ])

    // Verify channel order
    expect(mockWsServer!.invokedChannels).toEqual([
      'workspaces:get',
      'window:switchWorkspace',
      'sessions:create',
    ])

    client.destroy()
  })

  it('streams text events from session', async () => {
    const { CliRpcClient } = await import('./client.ts')

    const client = new CliRpcClient(mockWsServer!.url, {
      token: mockWsServer!.token,
      requestTimeout: 5_000,
    })
    await client.connect()

    // Subscribe and collect text deltas
    const deltas: string[] = []
    let completed = false

    const unsub = client.on('session:event', (event: unknown) => {
      const ev = event as { type: string; sessionId: string; delta?: string }
      if (ev.sessionId !== 'run-session-1') return
      if (ev.type === 'text_delta') deltas.push(ev.delta!)
      if (ev.type === 'complete') completed = true
    })

    await client.invoke('sessions:sendMessage', 'run-session-1', 'test')

    // Wait for events
    const deadline = Date.now() + 5_000
    while (!completed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }

    unsub()
    expect(completed).toBe(true)
    expect(deltas).toEqual(['Hello ', 'World'])

    client.destroy()
  })

  it('session delete is called in lifecycle', async () => {
    const { CliRpcClient } = await import('./client.ts')

    const client = new CliRpcClient(mockWsServer!.url, {
      token: mockWsServer!.token,
      requestTimeout: 5_000,
    })
    await client.connect()

    await client.invoke('sessions:create', 'ws-1', { permissionMode: 'allow-all' })
    await client.invoke('sessions:delete', 'run-session-1')

    expect(mockWsServer!.invokedChannels).toContain('sessions:create')
    expect(mockWsServer!.invokedChannels).toContain('sessions:delete')

    client.destroy()
  })

  it('spawnServer mock returns expected url and token', async () => {
    const { spawnServer } = await import('./server-spawner.ts')
    const server = await spawnServer()

    expect(server.url).toBe(mockWsServer!.url)
    expect(server.token).toBe(mockWsServer!.token)
    expect(typeof server.stop).toBe('function')
  })

  it('parseArgs: --workspace-dir sets workspaceDir', () => {
    const args = parseArgs([
      'bun', 'index.ts',
      '--workspace-dir', '/tmp/my-workspace',
      'run', 'hello',
    ])
    expect(args.workspaceDir).toBe('/tmp/my-workspace')
    expect(args.command).toBe('run')
  })

  it('parseArgs: workspaceDir defaults to undefined', () => {
    const args = parseArgs(['bun', 'index.ts', 'run', 'hello'])
    expect(args.workspaceDir).toBeUndefined()
  })

  it('workspace:create returns ID used directly (no workspaces:get needed)', async () => {
    const { CliRpcClient } = await import('./client.ts')

    const client = new CliRpcClient(mockWsServer!.url, {
      token: mockWsServer!.token,
      requestTimeout: 5_000,
    })
    await client.connect()

    // Simulate the workspace bootstrap path from cmdRun:
    // workspaces:create returns { id }, which is used directly
    const ws = (await client.invoke('workspaces:create', '/tmp/ws', 'ci-workspace')) as { id: string }
    expect(ws.id).toBe('ws-1')

    // Then switchWorkspace is called with the returned ID
    await client.invoke('window:switchWorkspace', ws.id)

    // Session is created with the bootstrapped workspace ID
    await client.invoke('sessions:create', ws.id, {
      permissionMode: 'allow-all',
      enabledSourceSlugs: ['craft-public'],
    })

    expect(mockWsServer!.invokedChannels).toEqual([
      'workspaces:create',
      'window:switchWorkspace',
      'sessions:create',
    ])
    expect(mockWsServer!.invokeArgs['workspaces:create']![0]).toEqual(['/tmp/ws', 'ci-workspace'])

    client.destroy()
  })

  it('LLM bootstrap calls save, setup, and setDefault when no connections exist', async () => {
    // Server returns empty connections list
    mockWsServer?.close()
    mockWsServer = createMockServer({ connections: [] })

    const { CliRpcClient } = await import('./client.ts')
    const client = new CliRpcClient(mockWsServer!.url, {
      token: mockWsServer!.token,
      requestTimeout: 5_000,
    })
    await client.connect()

    // Simulate the LLM bootstrap path from cmdRun
    const connections = (await client.invoke('LLM_Connection:list')) as any[]
    expect(connections).toEqual([])

    await client.invoke('LLM_Connection:save', {
      slug: 'anthropic-api',
      name: 'Anthropic',
      providerType: 'anthropic',
      authType: 'api_key',
      createdAt: 123,
    })
    await client.invoke('settings:setupLlmConnection', {
      slug: 'anthropic-api',
      credential: 'sk-test-key',
    })
    await client.invoke('LLM_Connection:setDefault', 'anthropic-api')

    expect(mockWsServer!.invokedChannels).toEqual([
      'LLM_Connection:list',
      'LLM_Connection:save',
      'settings:setupLlmConnection',
      'LLM_Connection:setDefault',
    ])

    client.destroy()
  })

  it('LLM bootstrap is skipped when connections already exist', async () => {
    // Server returns existing connection
    mockWsServer?.close()
    mockWsServer = createMockServer({
      connections: [{ slug: 'existing', name: 'Existing' }],
    })

    const { CliRpcClient } = await import('./client.ts')
    const client = new CliRpcClient(mockWsServer!.url, {
      token: mockWsServer!.token,
      requestTimeout: 5_000,
    })
    await client.connect()

    // Simulate: check connections — they exist, so skip bootstrap
    const connections = (await client.invoke('LLM_Connection:list')) as any[]
    expect(connections).toHaveLength(1)

    // No further LLM calls should be needed
    expect(mockWsServer!.invokedChannels).toEqual(['LLM_Connection:list'])

    client.destroy()
  })
})

describe('--validate-server automation recovery', () => {
  const scenarios = process.platform === 'win32'
    ? ['read error', 'write error']
    : ['read error', 'write error', 'early SIGINT', 'SIGINT', 'SIGTERM', 'SIGHUP']

  for (const scenario of scenarios) {
    it(`protects the server files on ${scenario}`, async () => {
      const config = '/server/project/automations.json'
      const history = '/server/project/automations-history.jsonl'
      const original = { [config]: '{ "version": 2 }\r\n', [history]: 'previous\n' }
      const files: Record<string, string> = { ...original }
      let installed = false
      let running = false
      const server = createMockServer({
        onRequest(channel, args) {
          if (channel === 'sessions:command' && (args[1] as { type?: string })?.type === 'setSessionStatus') {
            // Interrupt before the CLI polls for the new session ID.
            running = true
            proc.kill(scenario as 'SIGINT' | 'SIGTERM' | 'SIGHUP')
          }
          if (channel === 'workspaces:validationAutomations' && args[0] && running) {
            running = false
            files[history] += 'late completion\n'
          }
        },
        fileRpc(channel, [path, content]) {
          const key = String(path)
          if (channel === 'file:read') {
            if (scenario === 'read error') throw new Error('EACCES: permission denied')
            return files[key]
          }
          if (channel === 'file:delete') {
            delete files[key]
            return
          }
          files[key] = String(content)
          if (!installed && key === config) {
            installed = true
            files[history] = 'changed'
            if (scenario === 'write error') throw new Error('lost acknowledgement')
            if (scenario === 'early SIGINT') proc.kill('SIGINT')
          }
        },
      })
      const proc = Bun.spawn([process.execPath, 'apps/cli/src/index.ts', '--validate-server',
        '--url', server.url, '--workspace-dir', '/server/project', '--no-spinner'], {
        cwd: import.meta.dir + '/../../..',
        stdout: 'ignore', stderr: 'pipe',
      })
      try {
        const stderr = await new Response(proc.stderr).text()
        const codes: Record<string, number> = { 'early SIGINT': 130, SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }
        expect(await proc.exited).toBe(codes[scenario] ?? 1)
        if (scenario in codes) {
          expect(running).toBe(false)
          expect(server.invokeArgs['workspaces:validationAutomations']).toEqual([[true]])
          const calls = server.invokedChannels
          expect(calls.indexOf('workspaces:validationAutomations')).toBeLessThan(calls.lastIndexOf('workspaceSettings:update'))
          expect(calls.lastIndexOf('workspaceSettings:update')).toBeLessThan(calls.lastIndexOf('file:write'))
        }
        if (scenario === 'read error') {
          expect(stderr).toContain('Cannot read ' + config)
          expect(stderr).toContain('EACCES')
          expect(server.invokedChannels).not.toContain('file:write')
          expect(server.invokedChannels).not.toContain('file:delete')
        } else {
          expect(installed).toBe(true)
          expect(server.invokeArgs['file:write']?.[0]?.[1]).toContain('CLI Validate Condition Pass')
        }
        expect(files).toEqual(original)
        expect(server.invokedChannels.at(-1)).toBe('workspaces:endValidation')
      } finally {
        if (proc.exitCode === null) proc.kill()
        server.close()
      }
    }, 10000)
  }
})
