import { describe, expect, it } from 'bun:test'
import type { Message } from '@craft-agent/core'
import { formatTurnDetails, groupMessagesByTurn } from '../turn-utils'
import type { ActivityItem } from '../TurnCard'
import { extractOverlayCards } from '../../../lib/tool-parsers'
import { getToolOutputForDisplay } from '../../../lib/redact-error-details'

const SECRET = 'sk-test-fake-tool-error-638'
const tools = [
  { name: 'Read', input: { file_path: 'demo.txt' } },
  { name: 'Write', input: { file_path: 'demo.txt' } },
  { name: 'Write', input: { file_path: 'demo.txt', content: 'normal input stays unchanged' } },
  { name: 'Edit', input: { file_path: 'demo.txt', old_string: 'old', new_string: 'new' } },
  { name: 'Bash', input: { command: 'printf demo' } },
  { name: 'Grep', input: { pattern: 'demo', path: '.' } },
  { name: 'Glob', input: { pattern: '*.demo', path: '.' } },
  { name: 'WebSearch', input: {} },
  { name: 'Task', input: { description: 'inspect a fictional file' } },
  { name: 'mcp__session__call_llm', input: { prompt: 'summarize the fictional file' } },
  { name: 'mcp__demo__lookup', input: {} },
] as const

function resultFor(kind: 'text' | 'json'): string {
  if (kind === 'json') {
    return JSON.stringify({ error: `Authorization: Bearer ${SECRET}`, detail: 'fictional failure' })
  }
  return `Request failed: Authorization: Bearer ${SECRET}`
}

function activityFor(tool: typeof tools[number], content: string, status: ActivityItem['status']): ActivityItem {
  const error = status === 'error' ? getToolOutputForDisplay(content, true) : undefined
  return {
    id: `activity-${tool.name}-${status}`,
    type: 'tool',
    status,
    timestamp: 1,
    toolName: tool.name,
    toolInput: tool.input,
    content,
    error,
  }
}

function turnFor(tool: typeof tools[number], content: string, isError: boolean) {
  const messages: Message[] = [
    { id: 'user-1', role: 'user', content: 'Inspect the fictional file', timestamp: 1 },
    {
      id: `tool-${tool.name}`,
      role: 'tool',
      content: 'Running tool...',
      toolName: tool.name,
      toolUseId: `use-${tool.name}`,
      toolInput: tool.input,
      toolStatus: isError ? 'error' : 'completed',
      toolResult: content,
      isError,
      timestamp: 2,
    },
  ]
  const turn = groupMessagesByTurn(messages).find(candidate => candidate.type === 'assistant')
  if (!turn || turn.type !== 'assistant') throw new Error('assistant turn not found')
  return turn
}

describe('tool error display projection', () => {
  it('keeps escaped and literal line breaks equivalent', () => {
    const cases = [
      'sk-example12345678',
      'Bearer sample-token-value-123456',
      'pwd=pwd=sample-password-123456',
    ]

    for (const value of cases) {
      const json = `{"message":"first\\n${value}"}`
      const plain = `first\n${value}`
      const masked = '[REDACTED]'

      const redactedJson = getToolOutputForDisplay(json, true)
      const redactedPlain = getToolOutputForDisplay(plain, true)

      expect(redactedJson).toContain(masked)
      expect(redactedPlain).toContain(masked)
      expect(redactedJson).not.toContain(value)
      expect(redactedPlain).not.toContain(value)
    }
  })

  it('separates escaped prefixes at multiple depths', () => {
    const value = 'pwd={{SECRET_q7m2xvda}}'
    const inputs = [
      `{"message":"first${String.raw`\t`}${value}"}`,
      `{"message":"first${String.raw`\r`}${value}"}`,
      `{"message":"first${String.raw`\u000a`}${value}"}`,
      JSON.stringify({ message: JSON.stringify({ detail: `first\npwd=${value}` }) }),
    ]

    for (const input of inputs) {
      const redacted = getToolOutputForDisplay(input, true)

      expect(redacted).toContain('[REDACTED]')
      expect(redacted).not.toContain(value)
    }
  })

  it('keeps ordinary path text unchanged', () => {
    const path = 'C:\\new\\token-list'

    expect(getToolOutputForDisplay(path, true)).toBe(path)
  })

  it('preserves completed output in expanded details', () => {
    const raw = resultFor('json')
    const activity = activityFor(tools[0], raw, 'completed')
    const output = extractOverlayCards(activity).find(card => card.id === 'output')

    expect(JSON.stringify(output?.data)).toContain(SECRET)
  })

  for (const tool of tools) {
    for (const kind of ['text', 'json'] as const) {
      it(`${tool.name} masks ${kind} errors in the row and full-turn details`, () => {
        const raw = resultFor(kind)
        const turn = turnFor(tool, raw, true)
        const activity = turn.activities[0]
        const safe = getToolOutputForDisplay(raw, true)

        expect(activity?.error).toBe(safe)
        const markdown = formatTurnDetails(turn).markdown
        expect(markdown).toContain(safe)
        expect(markdown).not.toContain(SECRET)
      })

      it(`${tool.name} preserves ${kind} output in the success state`, () => {
        const raw = resultFor(kind)
        const turn = turnFor(tool, raw, false)
        const markdown = formatTurnDetails(turn).markdown

        expect(markdown).toContain(SECRET)
      })

      it(`${tool.name} masks ${kind} output in expanded details`, () => {
        const raw = resultFor(kind)
        const activity = activityFor(tool, raw, 'error')
        const output = extractOverlayCards(activity).find(card => card.id === 'output')
        const serialized = JSON.stringify(output?.data)
        const safe = getToolOutputForDisplay(raw, true)

        if (tool.name === 'Write' && 'content' in tool.input) {
          expect(serialized).toContain('normal input stays unchanged')
          expect(serialized).toContain(kind === 'json' ? '[REDACTED]' : safe)
        } else {
          expect(serialized).toContain(kind === 'json' ? '[REDACTED]' : safe)
          expect(serialized).not.toContain(SECRET)
        }
      })
    }
  }
})
