import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseAutomationsConfig, type ExecutionEntry } from '../types'
import { describeCron } from '../utils'

const errors: string[] = []
const successes: string[] = []
mock.module('sonner', () => ({ toast: { error: (s: string, options?: { description: string }) => errors.push(s + options?.description), success: (s: string) => successes.push(s) } }))
mock.module('react-i18next', () => ({
  useTranslation: () => ({ i18n: {}, t: (key: string, values: unknown) => key + (JSON.stringify(values) ?? '') }),
}))
mock.module('@/contexts/NavigationContext', () => ({ useNavigationActions: () => ({}) }))
mock.module('@/components/ui/EditPopover', () => ({ EditPopover: () => null, EditButton: () => null, getEditConfig: () => ({}) }))
mock.module('../AutomationAvatar', () => ({ AutomationAvatar: () => null }))
mock.module('../AutomationMenu', () => ({ AutomationMenu: () => null }))
mock.module('../AutomationActionRow', () => ({ AutomationActionRow: () => null }))
mock.module('../AutomationTestPanel', () => ({ AutomationTestPanel: () => null }))
mock.module('../PhaseBadge', () => ({ PhaseBadge: () => null }))
mock.module('@/components/info', () => ({
  Info_Page: Object.assign(({ children }: any) => children, { Content: 'div' }),
  Info_Table: Object.assign(({ children }: any) => children, { Row: ({ label }: any) => label }),
  Info_Section: ({ children }: any) => children,
  Info_Alert: Object.assign(() => null, { Title: 'div', Description: 'div' }), Info_Badge: () => null, Info_Markdown: () => null,
}))

const { ScheduledTasksOverview } = await import('../ScheduledTasksOverview')
const { AutomationEventTimeline } = await import('../AutomationEventTimeline')
const { AutomationInfoPage } = await import('../AutomationInfoPage')
const { useAutomationActions } = await import('../../../hooks/useAutomations')

it('112 reserves the first-task message for a successful empty read', () => {
  const render = (loadState: 'loading' | 'error' | 'ready') => renderToStaticMarkup(createElement(ScheduledTasksOverview, {
    automations: [], workspace: null, loadState, onRetry() {}, onSelectAutomation() {},
  }))
  expect(render('loading')).not.toContain('scheduledEmptyTitle')
  expect(render('error')).not.toContain('common.loading')
  expect(render('error')).toContain('automations.retry')
  expect(render('ready')).toContain('scheduledEmptyTitle')
})

it('113 preserves constraints outside simple cron schedules', () => {
  for (const cron of ['*/15 9 * * 1-5', '0 * * * 1', '0 9,10 * * *', '*/7 * * * *']) {
    expect(describeCron(cron)).toBe(cron)
  }
  expect(describeCron('*/15 * * * *')).toBe('Every 15 minutes')
})

const entry: ExecutionEntry = {
  id: 'one', automationId: 'id', event: 'SchedulerTick', timestamp: Date.now(), duration: 0,
  status: 'error', actionSummary: 'original', error: 'failure',
}

it('114 exposes the prompt failure on a collapsed disclosure', () => {
  const html = renderToStaticMarkup(createElement(AutomationEventTimeline, { entries: [entry] }))
  expect(html).toContain('failure')
  expect(html).toContain('aria-expanded="false"')
})

it('144 reports partial and total failures after replay', async () => {
  let actions!: ReturnType<typeof useAutomationActions>
  function Probe() {
    actions = useAutomationActions('workspace', [])
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  for (const count of [1, 2, 0]) {
    const results = [0, 1].map(i => ({ success: i >= count, error: i < count ? 'HTTP 500' : undefined }))
    Object.assign(globalThis, { window: { electronAPI: { replayAutomation: async () => ({ results }) } } })
    await actions.handleReplayAutomation({
      ...entry, target: { event: entry.event, id: entry.automationId, snapshot: '{}' },
      webhookDetails: { method: 'GET', url: '/', statusCode: 500, durationMs: 1 },
    })
    expect(successes.length).toBe(count ? 0 : 1)
    if (count) {
      expect(errors.at(-1)).toContain('HTTP 500')
      expect(errors.at(-1)).toContain('"failed":' + count)
    }
  }
})

it('167 hides future runs when paused', () => {
  const render = (enabled: boolean) => renderToStaticMarkup(createElement(AutomationInfoPage, {
    automation: {
      id: 'id', matcherIndex: 0, summary: '', name: 'test', enabled,
      cron: '0 9 * * *', event: 'SchedulerTick', actions: [],
    },
  }))
  expect(render(false)).not.toContain('automations.labelNextRuns')
  expect(render(true)).toContain('automations.labelNextRuns')
})

it('180 keeps retry outside the keyboard disclosure control', () => {
  const webhook = { ...entry, webhookDetails: { method: 'GET', url: '/', statusCode: 500, durationMs: 1 } }
  const html = renderToStaticMarkup(createElement(AutomationEventTimeline, { entries: [webhook], onReplay() {} }))
  expect(html).toMatch(/<button[^>]+aria-expanded="false".*?<\/button>.*?<button[^>]*>automations.retry<\/button>/)
})

it('70 forwards the selected failure and its exact matcher snapshot', async () => {
  const matcher = { id: 'id', actions: ['a', 'b'].map(url => ({ type: 'webhook', url })) }
  const items = parseAutomationsConfig({ automations: { SchedulerTick: [matcher] } })
  let actions!: ReturnType<typeof useAutomationActions>
  function Probe() {
    actions = useAutomationActions('workspace', items)
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  const replay = mock(async (..._args: unknown[]) => ({ results: [{ success: true }] }))
  Object.assign(globalThis, { window: { electronAPI: {
    getAutomationHistory: async () => matcher.actions.map(({ url }) => ({
      id: 'id', ts: 42, ok: url === 'a', webhook: { method: 'POST', url },
    })),
    replayAutomation: replay,
  } } })
  const [first, second] = await actions.getAutomationHistory('id')
  expect(first.id).not.toBe(second.id)
  await actions.handleReplayAutomation(second)
  expect(replay.mock.calls).toEqual([[
    'workspace', { id: 'id', event: 'SchedulerTick', snapshot: JSON.stringify(matcher) },
    { ts: 42, method: 'POST', url: 'b' },
  ]])
})

it('distinguishes changed configuration from indistinguishable webhook addresses', async () => {
  let actions!: ReturnType<typeof useAutomationActions>
  function Probe() {
    actions = useAutomationActions('workspace', [])
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  for (const [code, key] of [
    ['AUTOMATION_TARGET_CHANGED', 'automations.targetChanged'],
    ['AUTOMATION_WEBHOOK_AMBIGUOUS', 'automations.webhookAmbiguous'],
  ]) {
    Object.assign(globalThis, { window: { electronAPI: {
      replayAutomation: async () => { throw new Error(code) },
    } } })
    await actions.handleReplayAutomation({
      ...entry, target: { event: entry.event, id: entry.automationId, snapshot: '{}' },
      webhookDetails: { method: 'GET', url: '/', statusCode: 500, durationMs: 1 },
    })
    expect(errors.at(-1)).toContain(key)
    expect(errors.at(-1)).not.toContain('automations.checkTarget')
  }
})

it('reports the committed batch count and duplicate ID guidance on the first rejected deletion', async () => {
  const matchers = ['first', 'second', 'third'].map(prompt => ({ actions: [{ type: 'prompt', prompt }] }))
  const items = parseAutomationsConfig({ automations: { SchedulerTick: matchers } })
  let deleteSelected!: () => Promise<void>
  mock.module('@/hooks/useEntitySelection', () => ({ automationSelection: {
    useSelectedIds: () => new Set(items.map(item => item.id)),
    useSelection: () => ({ clearMultiSelect() {} }),
  } }))
  mock.module('@/components/ui/menu-context', () => ({ useMenuComponents: () => ({
    Separator: () => null,
    MenuItem: ({ variant, onClick }: any) => {
      if (variant === 'destructive') deleteSelected = onClick
      return null
    },
  }) }))
  const { BatchAutomationMenu } = await import('../BatchAutomationMenu')
  const snapshots: string[] = []
  Object.assign(globalThis, { window: { electronAPI: {
    deleteAutomation: async (_workspace: string, target: { snapshot: string }) => {
      snapshots.push(target.snapshot)
      if (snapshots.length === 2) throw new Error('AUTOMATION_DUPLICATE_ID')
    },
  } } })
  renderToStaticMarkup(createElement(BatchAutomationMenu, { automations: items, activeWorkspaceId: 'workspace' }))
  await deleteSelected()
  expect(snapshots).toEqual(matchers.slice(0, 2).map(m => JSON.stringify(m)))
  expect(errors.at(-1)).toContain('automations.batchDeleted{"count":1}')
  expect(errors.at(-1)).toContain('automations.duplicateId')
})

it('does not show legacy history without a persisted task ID', async () => {
  let actions!: ReturnType<typeof useAutomationActions>
  function Probe() { actions = useAutomationActions('workspace', parseAutomationsConfig({ automations: { SchedulerTick: [{ actions: [{ type: 'prompt', prompt: 'legacy' }] }] } })); return null }
  renderToStaticMarkup(createElement(Probe))
  Object.assign(globalThis, { window: { electronAPI: { getAutomationHistory: async () => [{ id: 'SchedulerTick-0', ts: 1, ok: true }] } } })
  expect(await actions.getAutomationHistory('SchedulerTick-0')).toEqual([])
})
