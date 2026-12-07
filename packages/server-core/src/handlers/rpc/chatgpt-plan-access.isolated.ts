import { afterAll, beforeEach, expect, it } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-plan-access-')))
const project = join(root, 'project')
const projectConfigPath = join(project, '.craft-agent', 'config.json')
const configDir = join(root, 'host')
mkdirSync(join(project, '.craft-agent'), { recursive: true })
mkdirSync(configDir)
copyFileSync(join(import.meta.dir, '../../../../../apps/electron/resources/config-defaults.json'), join(configDir, 'config-defaults.json'))
process.env.CRAFT_CONFIG_DIR = configDir

const { CHATGPT_PLAN_CONNECTION_SLUG: plan, loadStoredConfig, setDefaultLlmConnection } = await import('@craft-agent/shared/config')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { SessionManager } = await import('../../sessions/SessionManager')
const { registerLlmConnectionsHandlers } = await import('./llm-connections')
const { registerSessionsHandlers } = await import('./sessions')
const { registerSettingsHandlers } = await import('./settings')

const workspace = { id: 'project', name: 'Project', rootPath: project, directoryConfigId: 'directory', createdAt: 1 }
const ordinary = { slug: 'api-key-fixture', name: 'API key', providerType: 'pi', authType: 'api_key', createdAt: 1 }
const subscription = {
  slug: plan, name: 'ChatGPT Plan', providerType: 'pi', piAuthProvider: 'openai', authType: 'oauth', createdAt: 1,
  defaultModel: 'gpt-5.4-mini', models: ['gpt-5.4-mini', 'gpt-6.2-sol'],
}
const remote: RequestContext = { clientId: 'web', workspaceId: workspace.id, webContentsId: null, desktopClient: false }
const desktop: RequestContext = { ...remote, clientId: 'desktop', desktopClient: true }
const handlers = new Map<string, HandlerFn>()
const server: RpcServer = { handle: (channel, handler) => { handlers.set(channel, handler) }, push() {}, async invokeClient() {} }
const sessionManager = new SessionManager()
sessionManager.reinitializeAuth = async () => {}
sessionManager.refreshConnectionRuntime = async () => {}
const deps = {
  sessionManager,
  oauthFlowStore: {},
  platform: { getChatGptPlanAccessToken: async () => 'fixture-token', logger: { info() {}, error() {} } },
} as unknown as HandlerDeps
registerLlmConnectionsHandlers(server, deps)
registerSessionsHandlers(server, deps)
registerSettingsHandlers(server, deps)

function invoke(channel: string, ctx: RequestContext, ...args: unknown[]) {
  return handlers.get(channel)!(ctx, ...args)
}

beforeEach(() => {
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    workspaces: [workspace], llmConnections: [ordinary, subscription], defaultLlmConnection: ordinary.slug,
    activeWorkspaceId: workspace.id, activeSessionId: null,
  }))
  writeFileSync(projectConfigPath, JSON.stringify({ id: 'directory', name: 'Project', slug: 'project', createdAt: 1, updatedAt: 1 }))
})

afterAll(async () => {
  await sessionManager.shutdown()
  rmSync(root, { recursive: true, force: true })
})

it('hides the plan catalog and rejects connection changes from ordinary authenticated clients', async () => {
  const channels = RPC_CHANNELS.llmConnections
  for (const channel of [channels.LIST, channels.LIST_WITH_STATUS]) {
    expect((await invoke(channel, remote)).map((connection: { slug: string }) => connection.slug)).toEqual([ordinary.slug])
    expect((await invoke(channel, desktop)).map((connection: { slug: string }) => connection.slug)).toContain(plan)
  }
  expect(await invoke(channels.GET, remote, plan)).toBeNull()
  expect(await invoke(channels.GET, desktop, plan)).toMatchObject({ slug: plan })
  expect(await invoke(channels.SAVE, remote, { ...subscription, defaultModel: 'gpt-6.2-sol' })).toMatchObject({ success: false })
  expect(await invoke(channels.TEST, remote, plan)).toMatchObject({ success: false })
  expect(await invoke(channels.SET_DEFAULT, remote, plan)).toMatchObject({ success: false })
  expect(await invoke(channels.SET_WORKSPACE_DEFAULT, remote, workspace.id, plan)).toMatchObject({ success: false })
  expect(loadStoredConfig()?.defaultLlmConnection).toBe(ordinary.slug)
  expect(loadStoredConfig()?.llmConnections?.find(connection => connection.slug === plan)?.defaultModel)
    .toBe(subscription.defaultModel)
  expect(await invoke(channels.SET_DEFAULT, desktop, plan)).toMatchObject({ success: true })
  expect(loadStoredConfig()?.defaultLlmConnection).toBe(plan)
})

it('rejects explicit and inherited plan sessions from non-desktop callers', async () => {
  const create = (ctx: RequestContext, options?: unknown) => invoke(RPC_CHANNELS.sessions.CREATE, ctx, workspace.id, options)
  await expect(create(remote, { llmConnection: plan, creationSource: 'desktop' })).rejects.toThrow('ChatGPT plan')
  expect(setDefaultLlmConnection(plan)).toBe(true)
  await expect(create(remote)).rejects.toThrow('ChatGPT plan')
  expect(setDefaultLlmConnection(ordinary.slug)).toBe(true)
  expect(await invoke(RPC_CHANNELS.llmConnections.SET_WORKSPACE_DEFAULT, desktop, workspace.id, plan))
    .toEqual({ success: true })
  await expect(create(remote)).rejects.toThrow('ChatGPT plan')
  expect(sessionManager.getSessions()).toEqual([])
  await expect(create(remote, { llmConnection: ordinary.slug })).resolves.toMatchObject({ llmConnection: ordinary.slug })
  await expect(create(desktop, { llmConnection: plan })).resolves.toMatchObject({ llmConnection: plan })
})

it('guards alternate workspace and session settings that can select the plan', async () => {
  const { sessions, workspace: settings } = RPC_CHANNELS
  const unboundSession = await invoke(sessions.CREATE, remote, workspace.id)
  await expect(invoke(settings.SETTINGS_UPDATE, remote, workspace.id, 'defaultLlmConnection', plan))
    .rejects.toThrow()
  await invoke(settings.SETTINGS_UPDATE, desktop, workspace.id, 'defaultLlmConnection', plan)
  expect((await invoke(settings.SETTINGS_GET, remote, workspace.id)).defaultLlmConnection).toBeUndefined()
  expect((await invoke(settings.SETTINGS_GET, desktop, workspace.id)).defaultLlmConnection).toBe(plan)
  await expect(invoke(sessions.SET_MODEL, remote, unboundSession.id, workspace.id, 'gpt-6.2-sol'))
    .rejects.toThrow('ChatGPT plan')

  const session = await invoke(sessions.CREATE, remote, workspace.id, { llmConnection: ordinary.slug })
  const command = { type: 'setConnection', connectionSlug: plan }
  await expect(invoke(sessions.COMMAND, remote, session.id, command)).rejects.toThrow()
  await expect(invoke(sessions.SET_MODEL, remote, session.id, workspace.id, 'gpt-6.2-sol', plan)).rejects.toThrow()
  expect(sessionManager.getSessions().find(candidate => candidate.id === session.id)?.llmConnection).toBe(ordinary.slug)
  expect(loadStoredConfig()?.defaultLlmConnection).toBe(ordinary.slug)
  await invoke(sessions.COMMAND, desktop, session.id, command)
  expect(sessionManager.getSessions().find(candidate => candidate.id === session.id)?.llmConnection).toBe(plan)
})
