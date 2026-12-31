import { describe, expect, it } from 'bun:test'
import { groupMessagesByTurn } from '../turn-utils'
import type { Message } from '@craft-agent/core'

function toolTurn(tool: Partial<Message>): Message[] {
  return [
    { id: 'user-1', role: 'user', content: 'Read the file', timestamp: 1 },
    {
      id: 'tool-1',
      role: 'tool',
      content: 'Running Read...',
      toolName: 'Read',
      toolUseId: 'tool-use-1',
      toolStatus: 'completed',
      timestamp: 2,
      ...tool,
    },
  ]
}

function firstActivity(messages: Message[]) {
  const turn = groupMessagesByTurn(messages).find(candidate => candidate.type === 'assistant')
  if (!turn || turn.type !== 'assistant') throw new Error('assistant turn not found')
  return turn.activities[0]
}

describe('tool result display', () => {
  it('keeps a completed empty result empty instead of falling back to startup text', () => {
    const activity = firstActivity(toolTurn({ toolResult: '' }))

    expect(activity?.status).toBe('completed')
    expect(activity?.content).toBe('')
  })

  it('keeps startup text for old sessions with no saved tool result', () => {
    const activity = firstActivity(toolTurn({ toolResult: undefined }))

    expect(activity?.content).toBe('Running Read...')
  })

  it('keeps an explicitly saved normal result', () => {
    const activity = firstActivity(toolTurn({ toolResult: 'file contents' }))

    expect(activity?.content).toBe('file contents')
  })

  it('uses a generic error for an explicitly saved empty error result', () => {
    const activity = firstActivity(toolTurn({ toolResult: '', isError: true }))

    expect(activity?.error).toBe('Tool execution failed')
  })

  it('uses a generic error when stripping error tags leaves no message', () => {
    const activity = firstActivity(toolTurn({ toolResult: '<error><tool_use_error>  </tool_use_error></error>', isError: true }))

    expect(activity?.error).toBe('Tool execution failed')
  })

  it('redacts credential details in a tool error without changing normal output', () => {
    const activity = firstActivity(toolTurn({
      toolResult: 'Request failed: Authorization: Bearer sk-test-fake-123456789',
      isError: true,
    }))

    expect(activity?.error).toBe('Request failed: Authorization: Bearer [REDACTED]')
    expect(activity?.content).toBe('Request failed: Authorization: Bearer sk-test-fake-123456789')
  })
})
