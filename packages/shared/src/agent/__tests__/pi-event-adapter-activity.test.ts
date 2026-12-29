// input: Mock Pi lifecycle events that have no transcript representation
// output: Regression coverage for the live activity signals behind the processing indicator
// pos: Contract tests for the transient half of the Pi-to-Product event boundary

import { beforeEach, describe, expect, it } from 'bun:test'
import { PiEventAdapter } from '../backend/pi/event-adapter.ts'

describe('PiEventAdapter activity signals', () => {
  let adapter: PiEventAdapter

  beforeEach(() => {
    adapter = new PiEventAdapter()
    adapter.startTurn()
  })

  const signals = (event: Record<string, unknown>) =>
    [...adapter.adaptEvent(event as any)].flatMap(output => output.type === 'activity' ? [output.signal] : [])
  const update = (assistantMessageEvent: Record<string, unknown>) =>
    signals({ type: 'message_update', assistantMessageEvent })

  it('reports a model connection for assistant messages only', () => {
    expect(signals({ type: 'message_start', message: { role: 'user' } })).toEqual([])
    expect(signals({ type: 'message_start', message: { role: 'toolResult' } })).toEqual([])
    expect(signals({ type: 'message_start', message: { role: 'assistant', content: [] } }))
      .toEqual([{ kind: 'model_connected' }])
  })

  it('reports thinking before the first delta arrives', () => {
    expect(update({ type: 'thinking_start', contentIndex: 0 })).toEqual([{ kind: 'thinking_started' }])
  })

  it('projects a tool call being written as a tool name without its arguments', () => {
    const partial = {
      content: [{ type: 'toolCall', id: 'call-1', name: 'write', arguments: { path: '/secret/plan.md' } }],
    }
    const events = [
      ...adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, partial },
      } as any),
      ...adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '"/secret/plan.md"', partial },
      } as any),
    ]
    expect(events).toEqual([
      { type: 'activity', signal: { kind: 'tool_call_started', toolName: 'Write' } },
      { type: 'activity', signal: { kind: 'tool_call_delta' } },
    ])
    expect(JSON.stringify(events)).not.toContain('secret')
  })

  it('reports command output only when it changed', () => {
    signals({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'bun test' } })
    const output = (text: string) => signals({
      type: 'tool_execution_update',
      toolCallId: 'bash-1',
      partialResult: { content: text ? [{ type: 'text', text }] : [] },
    })
    expect(output('')).toEqual([])
    expect(output('1 pass')).toEqual([{ kind: 'tool_output', toolUseId: 'bash-1' }])
    expect(output('1 pass')).toEqual([])
    expect(output('2 pass')).toEqual([{ kind: 'tool_output', toolUseId: 'bash-1' }])
  })

  it('carries the retry delay and always reports the end of the retry', () => {
    const start = { type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 4_000, errorMessage: '529' }
    expect([...adapter.adaptEvent(start as any)]).toEqual([{
      type: 'activity',
      signal: { kind: 'retry_waiting', attempt: 2, maxAttempts: 3, delayMs: 4_000 },
    }])
    expect(signals({ type: 'auto_retry_end', success: true, attempt: 2 })).toEqual([{ kind: 'retry_ended' }])
    expect(signals({ type: 'auto_retry_end', success: false, attempt: 3 })).toEqual([{ kind: 'retry_ended' }])
  })

  it('closes compaction on success, failure and abort', () => {
    expect(signals({ type: 'compaction_start', reason: 'threshold' })).toEqual([{ kind: 'compaction_started' }])
    for (const outcome of [
      { result: {}, aborted: false },
      { aborted: false, errorMessage: 'summary is empty' },
      { aborted: true },
    ]) {
      expect(signals({ type: 'compaction_end', ...outcome })).toEqual([{ kind: 'compaction_ended' }])
    }
  })
})
