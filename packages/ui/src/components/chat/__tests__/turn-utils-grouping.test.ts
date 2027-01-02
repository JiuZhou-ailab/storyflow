// input: Turn activities and shared TurnCard rendering behavior
// output: Regression coverage for activity grouping, progress projection, response actions, and compact usage details
// pos: Guards the shared chat turn normalization and rendering contract

/**
 * Tests for activity grouping and helper utilities in turn-utils.ts
 *
 * These tests cover:
 * - groupActivitiesByParent() - Task subagent grouping
 * - legacy task-tool activities remain compatible with generic grouping
 * - computeLastChildSet() - Tree view last-child detection
 * - extractTaskOutputData() - TaskOutput JSON parsing (internal, tested indirectly)
 */

import * as React from 'react'
import { beforeAll, describe, it, expect, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { TooltipProvider } from '../../tooltip'
import {
  groupActivitiesByParent,
  groupMessagesByTurn,
  formatTurnDetails,
  formatTurnAsMarkdown,
  computeLastChildSet,
  isActivityGroup,
  type ActivityGroup,
} from '../turn-utils'
import type { ActivityItem } from '../TurnCard'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

let TurnCard: typeof import('../TurnCard').TurnCard
const testI18n = createInstance().use(initReactI18next)
await testI18n.init({
  lng: 'en',
  resources: { en: { translation: { 'chat.turnUsage.title': 'Turn usage' } } },
})

beforeAll(async () => {
  TurnCard = (await import('../TurnCard')).TurnCard
})

it('keeps complete commentary and tool Markdown in their original turn order', () => {
  const first = 'Review **the draft**.\n\nKeep both names.'
  const second = 'Verify the result.\n\n- First name\n- Second name'
  const turn = {
    type: 'assistant' as const,
    turnId: 'turn',
    timestamp: 0,
    isStreaming: false,
    isComplete: true,
    activities: [
      { id: 'c1', type: 'intermediate', status: 'completed', timestamp: 1, content: first },
      { id: 't1', type: 'tool', status: 'completed', timestamp: 2, toolName: 'Read', toolInput: { path: 'draft.md' }, content: '{"ok":true}' },
      { id: 'c2', type: 'intermediate', status: 'completed', timestamp: 3, content: second },
    ] satisfies ActivityItem[],
    response: { text: 'Done.', isStreaming: false },
  }
  const { parts, markdown } = formatTurnDetails(turn)
  expect(parts).toEqual([
    { type: 'markdown', content: '# Turn Details\n\n**Status:** Complete · 3 completed\n\n---\n\n## Activities\n' },
    { type: 'commentary', id: 'c1', pending: false, content: first },
    { type: 'markdown', content: '### ✅ Read\n\n**Input:**\n```json\n{\n  "path": "draft.md"\n}\n```\n\n**Result:**\n```json\n{\n  "ok": true\n}\n```\n' },
    { type: 'commentary', id: 'c2', pending: false, content: second },
    { type: 'markdown', content: '---\n\n## Response\n\nDone.' },
  ])
  expect(markdown).toBe([
    parts[0]!.content,
    `### 💭 Commentary\n\n${first}\n`,
    parts[2]!.content,
    `### 💭 Commentary\n\n${second}\n`,
    parts[4]!.content,
  ].join('\n'))
  expect(formatTurnAsMarkdown(turn)).toBe(markdown)
})

// ============================================================================
// Test Helpers
// ============================================================================

let activityIdCounter = 0

function resetCounters() {
  activityIdCounter = 0
}

/**
 * Create a basic activity item for testing
 */
function createActivity(
  overrides: Partial<ActivityItem> = {}
): ActivityItem {
  const id = `activity-${++activityIdCounter}`
  return {
    id,
    type: 'tool',
    status: 'completed',
    toolName: 'Read',
    toolUseId: `tu-${activityIdCounter}`,
    timestamp: Date.now() + activityIdCounter * 100,
    depth: 0,
    ...overrides,
  }
}

/**
 * Create a Task activity (parent tool that groups children)
 */
function createTaskActivity(
  description: string,
  overrides: Partial<ActivityItem> = {}
): ActivityItem {
  return createActivity({
    toolName: 'Task',
    toolInput: { description, subagent_type: 'Explore' },
    ...overrides,
  })
}

/**
 * Create a child activity with a parent reference
 */
function createChildActivity(
  parentToolUseId: string,
  overrides: Partial<ActivityItem> = {}
): ActivityItem {
  return createActivity({
    parentId: parentToolUseId,
    depth: 1,
    ...overrides,
  })
}

/**
 * Create a TaskOutput activity (provides duration/token data for parent Task)
 */
function createTaskOutputActivity(
  taskId: string,
  data: { durationMs?: number; inputTokens?: number; outputTokens?: number },
  overrides: Partial<ActivityItem> = {}
): ActivityItem {
  const content = JSON.stringify({
    result: 'Task completed',
    duration_ms: data.durationMs,
    usage: {
      input_tokens: data.inputTokens,
      output_tokens: data.outputTokens,
    },
  })
  return createActivity({
    toolName: 'TaskOutput',
    toolInput: { task_id: taskId },
    content,
    ...overrides,
  })
}

/**
 * Create a TodoWrite activity with todo items
 */
function createTodoWriteActivity(
  todos: Array<{ content: string; status: string; activeForm?: string }>,
  overrides: Partial<ActivityItem> = {}
): ActivityItem {
  return createActivity({
    toolName: 'TodoWrite',
    toolInput: { todos },
    content: 'Todo list updated successfully',
    status: 'completed',
    ...overrides,
  })
}

// ============================================================================
// groupActivitiesByParent Tests
// ============================================================================

describe('groupActivitiesByParent', () => {
  describe('empty and flat cases', () => {
    it('returns empty array for empty input', () => {
      resetCounters()
      const result = groupActivitiesByParent([])
      expect(result).toEqual([])
    })

    it('returns flat list when no Task tools present', () => {
      resetCounters()
      const activities = [
        createActivity({ toolName: 'Read' }),
        createActivity({ toolName: 'Grep' }),
        createActivity({ toolName: 'Write' }),
      ]

      const result = groupActivitiesByParent(activities)

      // Should return same activities (not grouped)
      expect(result.length).toBe(3)
      expect(result.every(item => !isActivityGroup(item))).toBe(true)
    })
  })

  describe('single Task with children', () => {
    it('groups child activities under Task parent', () => {
      resetCounters()
      const taskActivity = createTaskActivity('Search codebase')
      const child1 = createChildActivity(taskActivity.toolUseId!, { toolName: 'Grep' })
      const child2 = createChildActivity(taskActivity.toolUseId!, { toolName: 'Read' })

      const activities = [taskActivity, child1, child2]
      const result = groupActivitiesByParent(activities)

      // Should have 1 group
      expect(result.length).toBe(1)
      expect(isActivityGroup(result[0]!)).toBe(true)

      const group = result[0] as ActivityGroup
      expect(group.parent.id).toBe(taskActivity.id)
      expect(group.children.length).toBe(2)
      expect(group.children[0]!.id).toBe(child1.id)
      expect(group.children[1]!.id).toBe(child2.id)
    })

    it('maintains chronological order of children within group', () => {
      resetCounters()
      const taskActivity = createTaskActivity('Analyze code')

      // Create children with explicit timestamps out of order
      const child1 = createChildActivity(taskActivity.toolUseId!, {
        toolName: 'Read',
        timestamp: 3000,
      })
      const child2 = createChildActivity(taskActivity.toolUseId!, {
        toolName: 'Grep',
        timestamp: 1000,
      })
      const child3 = createChildActivity(taskActivity.toolUseId!, {
        toolName: 'Glob',
        timestamp: 2000,
      })

      // Input in arbitrary order
      const activities = [taskActivity, child1, child2, child3]
      const result = groupActivitiesByParent(activities)

      const group = result[0] as ActivityGroup
      // Children should be sorted by timestamp
      expect(group.children[0]!.toolName).toBe('Grep')   // timestamp 1000
      expect(group.children[1]!.toolName).toBe('Glob')   // timestamp 2000
      expect(group.children[2]!.toolName).toBe('Read')   // timestamp 3000
    })
  })

  describe('multiple Tasks with children', () => {
    it('groups each Task with its own children', () => {
      resetCounters()
      const task1 = createTaskActivity('First task')
      const task2 = createTaskActivity('Second task')

      const child1a = createChildActivity(task1.toolUseId!, { toolName: 'Read' })
      const child1b = createChildActivity(task1.toolUseId!, { toolName: 'Grep' })
      const child2a = createChildActivity(task2.toolUseId!, { toolName: 'Write' })

      const activities = [task1, child1a, child1b, task2, child2a]
      const result = groupActivitiesByParent(activities)

      expect(result.length).toBe(2)

      const group1 = result[0] as ActivityGroup
      expect(group1.parent.id).toBe(task1.id)
      expect(group1.children.length).toBe(2)

      const group2 = result[1] as ActivityGroup
      expect(group2.parent.id).toBe(task2.id)
      expect(group2.children.length).toBe(1)
    })
  })

  describe('mixed orphans and Task groups', () => {
    it('preserves orphan activities alongside Task groups in chronological order', () => {
      resetCounters()

      // Create activities with explicit timestamps
      const orphan1 = createActivity({ toolName: 'Read', timestamp: 1000 })
      const task = createTaskActivity('Search', { timestamp: 2000 })
      const child = createChildActivity(task.toolUseId!, { toolName: 'Grep', timestamp: 2500 })
      const orphan2 = createActivity({ toolName: 'Write', timestamp: 3000 })

      const activities = [orphan1, task, child, orphan2]
      const result = groupActivitiesByParent(activities)

      expect(result.length).toBe(3)

      // First item: orphan Read
      expect(isActivityGroup(result[0]!)).toBe(false)
      expect((result[0] as ActivityItem).toolName).toBe('Read')

      // Second item: Task group
      expect(isActivityGroup(result[1]!)).toBe(true)
      expect((result[1] as ActivityGroup).parent.toolName).toBe('Task')

      // Third item: orphan Write
      expect(isActivityGroup(result[2]!)).toBe(false)
      expect((result[2] as ActivityItem).toolName).toBe('Write')
    })
  })

  describe('TaskOutput data attachment', () => {
    it('attaches TaskOutput data to parent Task group via agentId chain', () => {
      resetCounters()

      // Task that ran in background returns agentId in its result
      const task = createTaskActivity('Background task', {
        content: 'Task completed successfully\n\nagentId: abc123',
        status: 'completed',
      })

      // TaskOutput references the agentId
      const taskOutput = createTaskOutputActivity('abc123', {
        durationMs: 5000,
        inputTokens: 1000,
        outputTokens: 500,
      })

      const activities = [task, taskOutput]
      const result = groupActivitiesByParent(activities)

      // TaskOutput should be hidden, only Task group visible
      expect(result.length).toBe(1)
      expect(isActivityGroup(result[0]!)).toBe(true)

      const group = result[0] as ActivityGroup
      expect(group.taskOutputData).toBeDefined()
      expect(group.taskOutputData!.durationMs).toBe(5000)
      expect(group.taskOutputData!.inputTokens).toBe(1000)
      expect(group.taskOutputData!.outputTokens).toBe(500)
    })

    it('handles Task without TaskOutput data gracefully', () => {
      resetCounters()

      const task = createTaskActivity('Simple task', { status: 'completed' })
      const child = createChildActivity(task.toolUseId!, { toolName: 'Read' })

      const activities = [task, child]
      const result = groupActivitiesByParent(activities)

      const group = result[0] as ActivityGroup
      expect(group.taskOutputData).toBeUndefined()
    })

    it('hides TaskOutput activities from result', () => {
      resetCounters()

      const task = createTaskActivity('Task with output', {
        content: 'Done\n\nagentId: xyz789',
        status: 'completed',
      })
      const taskOutput = createTaskOutputActivity('xyz789', { durationMs: 1000 })
      const orphan = createActivity({ toolName: 'Read' })

      const activities = [orphan, task, taskOutput]
      const result = groupActivitiesByParent(activities)

      // TaskOutput should not appear in result
      expect(result.length).toBe(2)
      expect(result.some(item =>
        !isActivityGroup(item) && (item as ActivityItem).toolName === 'TaskOutput'
      )).toBe(false)
    })
  })

  describe('edge cases', () => {
    it('handles Task with no children (empty group)', () => {
      resetCounters()

      const task = createTaskActivity('Empty task')
      const result = groupActivitiesByParent([task])

      expect(result.length).toBe(1)
      expect(isActivityGroup(result[0]!)).toBe(true)
      expect((result[0] as ActivityGroup).children.length).toBe(0)
    })

    it('shows children with missing parents as orphan activities at root level', () => {
      resetCounters()

      // Child references non-existent parent (parent Task doesn't exist)
      const orphanChild = createChildActivity('non-existent-parent', { toolName: 'Read' })
      const result = groupActivitiesByParent([orphanChild])

      // Orphaned children (with parentId pointing to non-existent Task) should
      // appear as standalone activities at root level, not be silently dropped.
      // This provides better visibility into edge cases where parent arrives late
      // or doesn't exist.
      expect(result.length).toBe(1)
      expect(isActivityGroup(result[0]!)).toBe(false)
      expect((result[0] as ActivityItem).toolName).toBe('Read')
    })

    it('handles malformed TaskOutput JSON gracefully', () => {
      resetCounters()

      const task = createTaskActivity('Task', {
        content: 'Done\n\nagentId: bad123',
        status: 'completed',
      })

      // TaskOutput with invalid JSON content
      const badTaskOutput = createActivity({
        toolName: 'TaskOutput',
        toolInput: { task_id: 'bad123' },
        content: 'not valid json',
        status: 'completed',
      })

      const activities = [task, badTaskOutput]
      const result = groupActivitiesByParent(activities)

      // Should still work, just without taskOutputData
      expect(result.length).toBe(1)
      const group = result[0] as ActivityGroup
      expect(group.taskOutputData).toBeUndefined()
    })
  })

  describe('stateless invariants (post-refactor)', () => {
    it('out-of-order stored messages: children before parent still group correctly', () => {
      resetCounters()

      // Simulate a restored session where children were persisted before
      // their parent Task (e.g., from parallel event processing).
      // The grouping must work regardless of insertion order.
      const task = createTaskActivity('Search code')
      const child1 = createChildActivity(task.toolUseId!, {
        toolName: 'Grep',
        timestamp: 1500,
      })
      const child2 = createChildActivity(task.toolUseId!, {
        toolName: 'Read',
        timestamp: 2000,
      })

      // Children appear BEFORE parent in the array
      const activities = [child1, child2, task]
      const result = groupActivitiesByParent(activities)

      // Should still produce a single group with both children
      expect(result.length).toBe(1)
      expect(isActivityGroup(result[0]!)).toBe(true)

      const group = result[0] as ActivityGroup
      expect(group.parent.id).toBe(task.id)
      expect(group.children.length).toBe(2)
    })

    it('restored session with nested Task hierarchy produces correct groups', () => {
      resetCounters()

      // Outer Task spawns an inner Task (nested subagent pattern).
      // After session restore, all activities arrive as a flat list.
      const outerTask = createTaskActivity('Explore codebase', { timestamp: 1000 })
      const innerTask = createChildActivity(outerTask.toolUseId!, {
        toolName: 'Task',
        toolInput: { description: 'Deep search', subagent_type: 'Explore' },
        timestamp: 1500,
      })
      const innerChild = createActivity({
        toolName: 'Grep',
        parentId: innerTask.toolUseId,
        depth: 2,
        timestamp: 2000,
      })
      const outerChild = createChildActivity(outerTask.toolUseId!, {
        toolName: 'Read',
        timestamp: 3000,
      })

      const activities = [outerTask, innerTask, innerChild, outerChild]
      const result = groupActivitiesByParent(activities)

      // Outer Task should be grouped with innerTask + outerChild as its children.
      // innerChild belongs to innerTask (depth 2), but groupActivitiesByParent
      // only groups by direct parentId, so innerChild is a child of innerTask.
      expect(result.length).toBe(1)
      expect(isActivityGroup(result[0]!)).toBe(true)

      const outerGroup = result[0] as ActivityGroup
      expect(outerGroup.parent.id).toBe(outerTask.id)
      // outerTask's direct children: innerTask and outerChild
      // innerChild has parentId = innerTask.toolUseId, not outerTask.toolUseId
      expect(outerGroup.children.length).toBe(2)
    })

    it('mixed top-level and nested tools group into correct turns', () => {
      resetCounters()

      // Realistic scenario: top-level Read, then a Task with children,
      // then another top-level Write. Verifies clean separation.
      const topRead = createActivity({
        toolName: 'Read',
        timestamp: 1000,
      })
      const task = createTaskActivity('Analyze', { timestamp: 2000 })
      const taskChild1 = createChildActivity(task.toolUseId!, {
        toolName: 'Grep',
        timestamp: 2500,
      })
      const taskChild2 = createChildActivity(task.toolUseId!, {
        toolName: 'Read',
        timestamp: 3000,
      })
      const topWrite = createActivity({
        toolName: 'Write',
        timestamp: 4000,
      })

      const activities = [topRead, task, taskChild1, taskChild2, topWrite]
      const result = groupActivitiesByParent(activities)

      // 3 items: topRead (standalone), Task group, topWrite (standalone)
      expect(result.length).toBe(3)

      expect(isActivityGroup(result[0]!)).toBe(false)
      expect((result[0] as ActivityItem).toolName).toBe('Read')

      expect(isActivityGroup(result[1]!)).toBe(true)
      const group = result[1] as ActivityGroup
      expect(group.parent.toolName).toBe('Task')
      expect(group.children.length).toBe(2)
      expect(group.children[0]!.toolName).toBe('Grep')
      expect(group.children[1]!.toolName).toBe('Read')

      expect(isActivityGroup(result[2]!)).toBe(false)
      expect((result[2] as ActivityItem).toolName).toBe('Write')
    })
  })
})

describe('native subagent activity projection', () => {
  it('renders each native subagent call as a first-level task summary', () => {
    resetCounters()
    const tasks = [
      'Research Agent Skills directories',
      'Research novel writing methods',
      'Research screenplay genres',
    ]
    const html = renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n: testI18n },
        React.createElement(TurnCard, {
          turnId: 'turn-1',
          activities: tasks.map((task, index) => createActivity({
            toolName: 'subagent',
            status: index === 0 ? 'running' : 'completed',
            toolInput: { task, capability: 'read_only' },
          })),
          isStreaming: true,
          isComplete: false,
          defaultExpanded: true,
        }))
    )

    for (const task of tasks) expect(html).toContain(task)
    expect(html).not.toContain('read_only')
    expect(html).not.toContain('&quot;tasks&quot;')
  })
})

describe('thinking activity projection', () => {
  it('renders one thinking indicator for a running intermediate activity', () => {
    const html = renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n: testI18n },
        React.createElement(TurnCard, {
          turnId: 'turn-1',
          activities: [createActivity({
            type: 'intermediate',
            status: 'running',
            content: 'partial commentary',
          })],
          isStreaming: true,
          isComplete: false,
          defaultExpanded: true,
        }))
    )

    expect(html.match(/Thinking\.\.\./g)).toHaveLength(1)
  })
})

describe('response presentation', () => {
  it('does not render the removed Markdown action', () => {
    const html = renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n: testI18n },
        React.createElement(TurnCard, {
          turnId: 'turn-with-legacy-popout',
          activities: [],
          response: {
            text: 'Final response',
            isStreaming: false,
            messageId: 'response-with-legacy-popout',
          },
          isStreaming: false,
          isComplete: true,
        }))
    )

    expect(html).toContain('data-message-actions')
    expect(html).not.toContain('>Markdown<')
  })

  it('renders ordinary final responses inline while keeping plans framed', () => {
    const responseHtml = renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n: testI18n },
        React.createElement(TurnCard, {
          turnId: 'turn-response',
          activities: [],
          response: {
            text: 'Final response',
            isStreaming: false,
            messageId: 'response-1',
          },
          isStreaming: false,
          isComplete: true,
          compactMode: true,
        }))
    )

    expect(responseHtml).toContain('data-search-root="response"')
    expect(responseHtml).not.toContain('rounded-[12px]')
    expect(responseHtml).not.toContain('overflow-y-auto')
    expect(responseHtml).not.toContain('max-height:540px')

    const planHtml = renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n: testI18n },
        React.createElement(TurnCard, {
          turnId: 'turn-plan',
          activities: [createActivity({
            type: 'plan',
            content: 'Plan response',
            messageId: 'plan-1',
          })],
          isStreaming: false,
          isComplete: true,
          compactMode: true,
        }))
    )

    expect(planHtml).toContain('border border-foreground/[0.09] rounded-[12px]')
    expect(planHtml).toContain('overflow-y-auto')
    expect(planHtml).toContain('max-height:540px')
  })

  it('folds completed turn usage into the response action footer', () => {
    const html = renderToStaticMarkup(
      React.createElement(TooltipProvider, null,
        React.createElement(I18nextProvider, { i18n: testI18n },
          React.createElement(TurnCard, {
            turnId: 'turn-with-usage',
            activities: [],
            response: {
              text: 'Final response',
              isStreaming: false,
              messageId: 'response-with-usage',
            },
            isStreaming: false,
            isComplete: true,
            metrics: {
              durationMs: 24_196,
              usage: {
                modelCalls: 2,
                inputTokens: 73_944,
                cacheReadTokens: 39_552,
                outputTokens: 1_008,
              },
            },
          }))
      )
    )

    expect(html.match(/aria-label="Turn usage"/g)).toHaveLength(1)
    expect(html).toContain('data-search-exclude="true"')
    expect(html).not.toContain('74k turn input')
  })

  it('keeps completed turn usage on a plan-only final output', () => {
    const [turn] = groupMessagesByTurn([{
      id: 'plan-with-usage',
      role: 'plan',
      content: 'Plan response',
      timestamp: 1,
      turnMetrics: { durationMs: 1_000 },
    }])

    expect(turn?.type).toBe('assistant')
    expect(turn?.type === 'assistant' ? turn.metrics : undefined).toEqual({ durationMs: 1_000 })

    const html = renderToStaticMarkup(
      React.createElement(TooltipProvider, null,
        React.createElement(I18nextProvider, { i18n: testI18n },
          React.createElement(TurnCard, {
            turnId: 'plan-with-usage',
            activities: [createActivity({
              type: 'plan',
              content: 'Plan response',
              messageId: 'plan-with-usage',
            })],
            isStreaming: false,
            isComplete: true,
            metrics: { durationMs: 1_000 },
          }))
      )
    )

    expect(html.match(/aria-label="Turn usage"/g)).toHaveLength(1)
  })
})

// ============================================================================
// computeLastChildSet Tests
// ============================================================================

describe('computeLastChildSet', () => {
  it('returns empty set for empty input', () => {
    resetCounters()
    const result = computeLastChildSet([])
    expect(result.size).toBe(0)
  })

  it('returns empty set when no activities have parents (all depth 0)', () => {
    resetCounters()
    const activities = [
      createActivity({ depth: 0 }),
      createActivity({ depth: 0 }),
      createActivity({ depth: 0 }),
    ]

    const result = computeLastChildSet(activities)
    expect(result.size).toBe(0)
  })

  it('identifies last child for single parent', () => {
    resetCounters()
    const parent = createActivity({ toolName: 'Task' })
    const child1 = createChildActivity(parent.toolUseId!, { toolName: 'Read' })
    const child2 = createChildActivity(parent.toolUseId!, { toolName: 'Grep' })
    const child3 = createChildActivity(parent.toolUseId!, { toolName: 'Write' })

    const activities = [parent, child1, child2, child3]
    const result = computeLastChildSet(activities)

    // Only child3 should be in the set (last child of parent)
    expect(result.size).toBe(1)
    expect(result.has(child3.id)).toBe(true)
    expect(result.has(child1.id)).toBe(false)
    expect(result.has(child2.id)).toBe(false)
  })

  it('identifies last child for multiple parents', () => {
    resetCounters()
    const parent1 = createActivity({ toolName: 'Task' })
    const parent2 = createActivity({ toolName: 'Task' })

    const child1a = createChildActivity(parent1.toolUseId!, { toolName: 'Read' })
    const child1b = createChildActivity(parent1.toolUseId!, { toolName: 'Grep' })
    const child2a = createChildActivity(parent2.toolUseId!, { toolName: 'Write' })

    const activities = [parent1, child1a, child1b, parent2, child2a]
    const result = computeLastChildSet(activities)

    // child1b is last child of parent1, child2a is last child of parent2
    expect(result.size).toBe(2)
    expect(result.has(child1b.id)).toBe(true)
    expect(result.has(child2a.id)).toBe(true)
    expect(result.has(child1a.id)).toBe(false)
  })

  it('handles nested parent-child relationships (depth > 1)', () => {
    resetCounters()
    const grandparent = createActivity({ toolName: 'Task', depth: 0 })
    const parent = createChildActivity(grandparent.toolUseId!, {
      toolName: 'Task',
      depth: 1,
    })
    const child1 = createActivity({
      toolName: 'Read',
      parentId: parent.toolUseId,
      depth: 2,
    })
    const child2 = createActivity({
      toolName: 'Grep',
      parentId: parent.toolUseId,
      depth: 2,
    })

    const activities = [grandparent, parent, child1, child2]
    const result = computeLastChildSet(activities)

    // parent is last child of grandparent, child2 is last child of parent
    expect(result.size).toBe(2)
    expect(result.has(parent.id)).toBe(true)
    expect(result.has(child2.id)).toBe(true)
  })

  it('handles single child (is both first and last)', () => {
    resetCounters()
    const parent = createActivity({ toolName: 'Task' })
    const onlyChild = createChildActivity(parent.toolUseId!, { toolName: 'Read' })

    const activities = [parent, onlyChild]
    const result = computeLastChildSet(activities)

    expect(result.size).toBe(1)
    expect(result.has(onlyChild.id)).toBe(true)
  })
})

// ============================================================================
// isActivityGroup Type Guard Tests
// ============================================================================

describe('isActivityGroup', () => {
  it('returns true for ActivityGroup objects', () => {
    resetCounters()
    const group: ActivityGroup = {
      type: 'group',
      parent: createActivity({ toolName: 'Task' }),
      children: [],
    }

    expect(isActivityGroup(group)).toBe(true)
  })

  it('returns false for ActivityItem objects', () => {
    resetCounters()
    const activity = createActivity({ toolName: 'Read' })

    expect(isActivityGroup(activity)).toBe(false)
  })

  it('returns false for activity with type property that is not "group"', () => {
    resetCounters()
    const activity = createActivity({ type: 'tool' })

    expect(isActivityGroup(activity)).toBe(false)
  })
})

// ============================================================================
// Legacy task-tool activity grouping
// ============================================================================

describe('legacy task-tool grouping', () => {
  it('includes TodoWrite activities in flat list (not grouped)', () => {
    resetCounters()
    const todoActivity = createTodoWriteActivity([
      { content: 'First task', status: 'completed' },
      { content: 'Second task', status: 'in_progress', activeForm: 'Working on second task' },
    ])

    const result = groupActivitiesByParent([todoActivity])

    expect(result.length).toBe(1)
    expect(isActivityGroup(result[0]!)).toBe(false)
    expect((result[0] as ActivityItem).toolName).toBe('TodoWrite')
  })

  it('handles TodoWrite as child of Task', () => {
    resetCounters()
    const task = createTaskActivity('Plan implementation')
    const todoChild = createTodoWriteActivity(
      [{ content: 'Step 1', status: 'pending' }],
      { parentId: task.toolUseId, depth: 1 }
    )

    const activities = [task, todoChild]
    const result = groupActivitiesByParent(activities)

    expect(result.length).toBe(1)
    const group = result[0] as ActivityGroup
    expect(group.children.length).toBe(1)
    expect(group.children[0]!.toolName).toBe('TodoWrite')
  })

  it('includes SDK 0.3 TaskUpdate activities in flat list', () => {
    resetCounters()
    const taskUpdateActivity = createActivity({
      toolName: 'TaskUpdate',
      toolInput: { content: 'Review SDK changelog', status: 'in_progress' },
      content: 'Task updated',
      status: 'completed',
    })

    const result = groupActivitiesByParent([taskUpdateActivity])

    expect(result.length).toBe(1)
    expect(isActivityGroup(result[0]!)).toBe(false)
    expect((result[0] as ActivityItem).toolName).toBe('TaskUpdate')
  })
})
