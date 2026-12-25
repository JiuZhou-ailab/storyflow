// input: Agent callbacks, in-memory sessions, and temporary attachment files
// output: Coverage for workspace-scoped session tools and session attachments
// pos: Regression tests at the SessionManager-to-agent callback boundary

import { afterEach, expect, it, mock, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as handlers from '@craft-agent/server-core/handlers'
import { CONSOLE_LOGGER } from '@craft-agent/server-core/runtime'
import { PrivilegedExecutionBroker } from '@craft-agent/server-core/services'
import {
  getSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
} from '@craft-agent/shared/agent/session-scoped-tool-callback-registry'
import { getFreeConversationWorkspace } from '@craft-agent/shared/workspaces'
import { createManagedSession, managedToSession, type AgentInstance } from './managed-session'
import { wireAgentCallbacks, type WireAgentCallbacksDeps } from './wire-agent-callbacks'

const sourceId = 'callback-source'
const sameWorkspaceId = 'callback-peer'
const otherWorkspaceId = 'callback-other'

afterEach(() => unregisterSessionScopedToolCallbacks(sourceId))

function setup(workspace = {
  id: 'callback-workspace',
  name: 'Test Project',
  slug: 'callback-workspace',
  rootPath: tmpdir(),
  createdAt: 1,
}) {
  const managed = createManagedSession({ id: sourceId }, workspace)
  const peer = createManagedSession({ id: sameWorkspaceId }, { ...workspace })
  const other = createManagedSession({ id: otherWorkspaceId }, { ...workspace, id: 'other-workspace' })
  const sessions = new Map([managed, peer, other].map(session => [session.id, session]))
  const createSession = mock<WireAgentCallbacksDeps['createSession']>(async () => {
    throw new Error('Unexpected session creation')
  })
  const sendMessage = mock<WireAgentCallbacksDeps['sendMessage']>(async () => {})
  const setSessionLabels = mock<WireAgentCallbacksDeps['setSessionLabels']>(async () => {})
  const setSessionStatus = mock<WireAgentCallbacksDeps['setSessionStatus']>(async () => {})
  const agent = {} as AgentInstance
  const sendEvent = mock<WireAgentCallbacksDeps['sendEvent']>(() => {})

  wireAgentCallbacks(agent, managed, {
    sendEvent,
    persistSession: () => {},
    monotonic: () => 1,
    getBrowserPaneManager: () => null,
    hasActiveAdminRememberApproval: () => false,
    privilegedExecutionBroker: new PrivilegedExecutionBroker(CONSOLE_LOGGER),
    pendingPermissionRequests: new Map(),
    pendingUserQuestions: new Map(),
    advanceUserQuestionRevision: () => ({ epoch: 'test', sequence: 1 }),
    getAuthRequestDescription: () => '',
    handlePlanSubmitted: async () => {},
    createSession,
    sendMessage,
    getSession: id => sessions.get(id),
    getSessions: () => [],
    setSessionLabels,
    setSessionStatus,
  })

  return {
    agent,
    sendEvent,
    managed,
    peer,
    callbacks: getSessionScopedToolCallbacks(managed.id)!,
    createSession,
    sendMessage,
    setSessionLabels,
    setSessionStatus,
  }
}

it.each([otherWorkspaceId, 'missing-session'])('rejects unavailable session %s for every targeted callback', async (targetId) => {
  const { callbacks, sendMessage, setSessionLabels, setSessionStatus } = setup()
  const notFound = `Session not found: ${targetId}`

  expect(callbacks.getSessionInfoFn!(targetId)).toBeNull()
  await expect(callbacks.setSessionLabelsFn!(targetId, ['review'])).rejects.toThrow(notFound)
  await expect(callbacks.setSessionStatusFn!(targetId, 'done')).rejects.toThrow(notFound)
  await expect(callbacks.sendAgentMessageFn!(targetId, 'hello')).rejects.toThrow(notFound)
  expect(setSessionLabels).not.toHaveBeenCalled()
  expect(setSessionStatus).not.toHaveBeenCalled()
  expect(sendMessage).not.toHaveBeenCalled()
})

it('allows same-workspace callbacks and defaults metadata tools to the current session', async () => {
  const { callbacks, sendMessage, setSessionLabels, setSessionStatus } = setup()

  expect(callbacks.getSessionInfoFn!(sameWorkspaceId)?.id).toBe(sameWorkspaceId)
  expect(callbacks.getSessionInfoFn!()?.id).toBe(sourceId)
  await callbacks.setSessionLabelsFn!(sameWorkspaceId, ['review'])
  await callbacks.setSessionLabelsFn!(undefined, [])
  await callbacks.setSessionStatusFn!(sameWorkspaceId, 'done')
  await callbacks.setSessionStatusFn!(undefined, 'todo')
  await callbacks.sendAgentMessageFn!(sameWorkspaceId, 'hello')

  expect(setSessionLabels.mock.calls).toEqual([[sameWorkspaceId, ['review']], [sourceId, []]])
  expect(setSessionStatus.mock.calls).toEqual([[sameWorkspaceId, 'done'], [sourceId, 'todo']])
  expect(sendMessage).toHaveBeenCalledWith(sameWorkspaceId, 'hello', undefined)
})

it('forwards only workspace and target working directory attachments via send_agent_message', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-message-')))
  const homeDir = realpathSync(mkdtempSync(join(homedir(), 'storyflow-message-')))
  const workspaceDir = join(root, 'workspace')
  const allowedDirs = spyOn(handlers, 'getWorkspaceAllowedDirs').mockImplementation(() => [workspaceDir])
  try {
    const { callbacks, peer, sendMessage } = setup()
    peer.workingDirectory = join(root, 'target')
    mkdirSync(workspaceDir)
    mkdirSync(peer.workingDirectory)
    const workspaceFile = join(workspaceDir, 'project.txt')
    const targetFile = join(peer.workingDirectory, 'target.txt')
    const files = [join(homeDir, 'home.txt'), workspaceFile, join(root, 'temp.txt'), targetFile]
    for (const path of files) writeFileSync(path, 'attachment')

    await callbacks.sendAgentMessageFn!(sameWorkspaceId, 'Review', files.map(path => ({ path })))

    expect(allowedDirs).toHaveBeenCalledWith(peer.workspace.id)
    expect(sendMessage.mock.calls).toEqual([[sameWorkspaceId, 'Review', [
      expect.objectContaining({ path: workspaceFile }),
      expect.objectContaining({ path: targetFile }),
    ]]])
  } finally {
    allowedDirs.mockRestore()
    rmSync(homeDir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

it('only forwards allowed Free Conversation attachments when the requested cwd is ignored', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-spawn-attachments-')))
  try {
    const workspace = { ...getFreeConversationWorkspace(), rootPath: join(root, 'workspace') }
    const { agent, createSession, sendMessage } = setup(workspace)
    const effectiveDir = join(workspace.rootPath, 'sessions', 'spawned', 'work')
    const requestedDir = join(root, 'outside')
    mkdirSync(effectiveDir, { recursive: true })
    mkdirSync(requestedDir)
    const allowedFile = join(effectiveDir, 'allowed.txt')
    const outsideFile = join(requestedDir, 'outside.txt')
    writeFileSync(allowedFile, 'allowed')
    writeFileSync(outsideFile, 'outside')
    createSession.mockResolvedValueOnce(managedToSession(createManagedSession(
      { id: 'spawned' }, workspace, { workingDirectory: effectiveDir },
    )))

    const result = await agent.onSpawnSession!({
      prompt: 'Review the attachment',
      workingDirectory: requestedDir,
      attachments: [{ path: outsideFile }, { path: allowedFile, name: 'notes.txt' }],
    })

    expect(createSession).toHaveBeenCalledWith(workspace.id, expect.objectContaining({ workingDirectory: requestedDir }))
    expect(result.sessionId).toBe('spawned')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith('spawned', 'Review the attachment', [
      expect.objectContaining({ path: allowedFile, name: 'notes.txt' }),
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('returns the auth tool result before publishing the pause, leaving completion to the chat loop', async () => {
  const { agent, managed, sendEvent } = setup()
  const settled = Promise.withResolvers<void>()
  managed.agent = agent
  managed.isProcessing = true
  const interrupt = mock(() => {})
  agent.interruptForHandoff = interrupt
  agent.waitForNativeTurn = () => settled.promise
  agent.onAuthRequest!({ type: 'oauth', requestId: 'auth-1', sessionId: managed.id, sourceName: 'Test', sourceSlug: 'test' })
  expect(interrupt).toHaveBeenCalledTimes(1)
  expect(managed.isProcessing).toBe(true)
  expect(sendEvent).not.toHaveBeenCalled()
  settled.resolve()
  await settled.promise
  expect(sendEvent.mock.calls.map(([event]) => event.type)).toEqual(['auth_request'])
})
