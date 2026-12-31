// input: A subagent_progress event for a running tool in a managed session
// output: Proof that the Host forwards it, keeps it for reloads, and starts no background task
// pos: Host boundary test for foreground subagent progress

import { expect, it } from 'bun:test'
import { messageToStored } from '@craft-agent/core/types'
import { createManagedSession, SessionManager } from './SessionManager.ts'

it('forwards subagent progress without persisting it or registering a background task', async () => {
  const sm = new SessionManager((_workspaceId, managed) => managed.workspace)
  const managed = createManagedSession(
    { id: 'session-1', name: 'test' },
    { id: 'ws-1', name: 'Workspace', rootPath: '/tmp/subagent-progress', createdAt: 1 } as never,
    { messagesLoaded: true } as never,
  )
  managed.messages = [{
    id: 'tool-1', role: 'tool', content: '', timestamp: 1, toolName: 'subagent', toolUseId: 'call-1', toolStatus: 'executing',
  }]
  ;(sm as any).sessions.set(managed.id, managed)
  const events: unknown[] = []
  sm.setEventSink((channel, _target, event) => { if (channel === 'session:event') events.push(event) })
  const progress = { step: 2, currentTool: 'Bash', filesWritten: 1, startedAt: 10 }

  await (sm as any).processEvent(managed, { type: 'subagent_progress', toolUseId: 'call-1', progress })

  expect(events).toEqual([{ type: 'subagent_progress', sessionId: 'session-1', toolUseId: 'call-1', progress }])
  expect(managed.messages[0]!.subagentProgress).toEqual(progress)
  expect(messageToStored(managed.messages[0]!)).not.toHaveProperty('subagentProgress')
  expect(managed.activeBackgroundTasks?.size ?? 0).toBe(0)
})
