// input: Agent callbacks, in-memory sessions, and temporary attachment files
// output: Coverage for workspace-scoped session tools and spawn attachments
// pos: Regression tests at the SessionManager-to-agent callback boundary

import { afterEach, expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

  wireAgentCallbacks(agent, managed, {
    sendEvent: () => {},
    persistSession: () => {},
    monotonic: () => 1,
    setProcessing: () => {},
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
