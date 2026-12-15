// input: Standard perf fixture + built Electron app
// output: Measured 100-switch response times (P50/P95/max ms) and post-GC JS heap growth (%) for long sessions and multi-tab switching
// pos: Performance and memory regression acceptance script for issue #369 item 4

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  launchApp,
  evalOn,
  heapUsed,
  waitFor,
  sleep,
  DEFAULT_FIXTURE,
  type LaunchedApp,
} from './launch.ts'
import {
  buildSizeAwareRing,
  buildSwitchRing,
  LARGE_SESSION_MESSAGES,
  percentile,
  type SessionRef,
} from './contract.ts'
import {
  expandWritingChapterDirectoryExpression,
  openFixtureProjectExpression,
  projectButtonsReadyExpression,
  writingChapterLabel,
  writingChapterMountedExpression,
  writingDocumentReadyExpression,
} from './navigation.ts'
import { enterFirstWritingWorkspace, openExpandedProjectSession } from './run.ts'

const FIXTURE = process.env.PERF_FIXTURE || DEFAULT_FIXTURE
const LOOPS = Number.parseInt(process.env.PERF_RIGHT_SWITCH_LOOPS || '100', 10)
const TAB_COUNT = 12
const TARGET_SESSION_P95_MS = 100
const TARGET_DOC_SWITCH_P95_MS = 300
const TARGET_LEAK_PCT = 10
const SWITCH_COMPLETE_RE = /Session switch complete:\s*([\d.]+)\s*ms/i

interface SwitchReport {
  loops: number
  longSessionSwitches: {
    rightSidebarOpen: boolean
    samples: number
    p50Ms: number
    p95Ms: number
    maxMs: number
    wallP50Ms: number
    wallP95Ms: number
    baselineMb: number
    afterMb: number
    deltaPct: number
    passLatency: boolean
    passMemory: boolean
  }
  multiTabSwitches: {
    openTabs: number
    tabUiP50Ms: number
    tabUiP95Ms: number
    tabUiMaxMs: number
    docReadyP50Ms: number
    docReadyP95Ms: number
    docReadyMaxMs: number
    baselineMb: number
    afterMb: number
    deltaPct: number
    passLatency: boolean
    passMemory: boolean
  }
}

async function dismissAnnouncement(live: LaunchedApp): Promise<void> {
  const appeared = await waitFor(
    live,
    `Array.from(document.querySelectorAll('button')).some((b) => b.textContent?.trim() === '继续使用')`,
    2_000,
    'update announcement',
  ).then(() => true, () => false)
  if (!appeared) return
  await evalOn(live, `Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === '继续使用')?.click()`)
}

async function attachRendererSwitchCollector(live: LaunchedApp): Promise<number[]> {
  const durations: number[] = []
  await live.cdp.send('Runtime.enable', {}, live.sid)
  live.cdp.on('Runtime.consoleAPICalled', (params, sid) => {
    if (sid && sid !== live.sid) return
    const text = (params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ')
    const match = text.match(SWITCH_COMPLETE_RE)
    if (match) durations.push(parseFloat(match[1]))
  })
  return durations
}

async function navigateAndAwaitSessionSwitch(
  live: LaunchedApp,
  targetId: string,
  switchDurations: number[],
  timeoutMs = 5_000,
): Promise<number | null> {
  const before = switchDurations.length
  await evalOn(
    live,
    `window.dispatchEvent(new CustomEvent('craft-agent-navigate', { detail: { route: ${JSON.stringify(`allSessions/session/${targetId}`)} }, bubbles: true }))`,
  )
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (switchDurations.length > before) {
      return switchDurations[switchDurations.length - 1]!
    }
    await sleep(10)
  }
  return null
}

async function measureLongSessionSwitches(live: LaunchedApp): Promise<SwitchReport['longSessionSwitches']> {
  const switchDurations = await attachRendererSwitchCollector(live)
  await waitFor(live, projectButtonsReadyExpression(), 60_000, 'ActivityRail ready')
  await dismissAnnouncement(live)
  await evalOn(live, openFixtureProjectExpression('sessions'))
  await openExpandedProjectSession(live)
  await waitFor(live, `(async () => (await window.electronAPI.getSessions()).length >= 2)()`, 60_000, 'sessions loaded')

  // Keep the right sidebar expanded while switching long sessions so sidebar effects are exercised too.
  await evalOn(live, `document.querySelector('[aria-label="展开右侧栏"]')?.click()`)
  await sleep(150)
  const rightSidebarOpen = await evalOn<boolean>(
    live,
    `document.querySelector('[aria-label="收起右侧栏"], [aria-label*="右侧栏"]') !== null`,
  )

  const refs = await evalOn<SessionRef[]>(live, `(async () => {
    const list = await window.electronAPI.getSessions()
    return list.filter(s => s && s.id).map(s => ({ id: s.id, messageCount: Number(s.messageCount) || 0 }))
  })()`)
  const topRefs = [...refs]
    .sort((a, b) => b.messageCount - a.messageCount || a.id.localeCompare(b.id))
    .slice(0, 20)
  const warmRing = buildSizeAwareRing(topRefs, Math.min(20, topRefs.length))
  const switchRing = buildSwitchRing(topRefs, LOOPS + 1)
  if (!topRefs.some((s) => s.messageCount >= LARGE_SESSION_MESSAGES)) {
    throw new Error('Expected at least one 1000-message session in fixture')
  }

  // Warm the full ring plus two full alternating cycles so transcript working-set slots,
  // virtualizer caches, and markdown/highlight caches reach steady state before baseline.
  for (const target of [...warmRing, ...buildSwitchRing(topRefs, 41)]) {
    await navigateAndAwaitSessionSwitch(live, target, switchDurations)
  }
  await navigateAndAwaitSessionSwitch(live, switchRing[0]!, switchDurations)
  await sleep(400)
  const baseline = await heapUsed(live)

  switchDurations.length = 0
  const wallDurations: number[] = []
  for (let i = 0; i < LOOPS; i += 1) {
    const target = switchRing[(i + 1) % switchRing.length]!
    const started = performance.now()
    await navigateAndAwaitSessionSwitch(live, target, switchDurations)
    wallDurations.push(performance.now() - started)
  }
  if (switchDurations.length === 0) {
    throw new Error('Long-session switch scenario captured 0 rendererPerf samples')
  }

  // Land on large session parity matching baseline if LOOPS is odd.
  if (LOOPS % 2 === 1) {
    await navigateAndAwaitSessionSwitch(live, switchRing[0]!, switchDurations)
  }
  await sleep(400)
  const after = await heapUsed(live)
  const deltaPct = baseline > 0 ? ((after - baseline) / baseline) * 100 : 0
  const p50Ms = percentile(switchDurations, 0.5)
  const p95Ms = percentile(switchDurations, 0.95)
  const maxMs = Math.max(...switchDurations)
  const wallP50Ms = percentile(wallDurations, 0.5)
  const wallP95Ms = percentile(wallDurations, 0.95)

  return {
    rightSidebarOpen,
    samples: switchDurations.length,
    p50Ms: Number(p50Ms.toFixed(1)),
    p95Ms: Number(p95Ms.toFixed(1)),
    maxMs: Number(maxMs.toFixed(1)),
    wallP50Ms: Number(wallP50Ms.toFixed(1)),
    wallP95Ms: Number(wallP95Ms.toFixed(1)),
    baselineMb: Number((baseline / 1e6).toFixed(2)),
    afterMb: Number((after / 1e6).toFixed(2)),
    deltaPct: Number(deltaPct.toFixed(2)),
    passLatency: p95Ms <= TARGET_SESSION_P95_MS,
    passMemory: deltaPct <= TARGET_LEAK_PCT,
  }
}

async function measureMultiTabSwitches(live: LaunchedApp): Promise<SwitchReport['multiTabSwitches']> {
  await enterFirstWritingWorkspace(live)
  await evalOn(live, expandWritingChapterDirectoryExpression())

  for (let ch = 1; ch <= TAB_COUNT; ch += 1) {
    const label = writingChapterLabel(ch)
    await waitFor(live, writingChapterMountedExpression(ch), 10_000, `${label} mounted`)
    await evalOn(live, `(() => {
      const panel = document.querySelector('[data-panel-role="directory"]')
      const row = Array.from(panel?.querySelectorAll('[role="treeitem"]') || []).find((el) => (el.textContent || '').includes(${JSON.stringify(label)}))
      row?.scrollIntoView({ block: 'center' })
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }))
    })()`)
    await waitFor(live, writingDocumentReadyExpression(ch), 15_000, `${label} loaded`)
  }
  await waitFor(live, `document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]').length === ${TAB_COUNT}`, 5_000, '12 tabs opened')

  const switchOneTabInPage = async (tabIdx: number): Promise<{ uiMs: number; docReadyMs: number }> => {
    return evalOn<{ uiMs: number; docReadyMs: number }>(
      live,
      `(async () => {
        const tabs = Array.from(document.querySelectorAll('[data-panel-role="writing-file-tabs"] [role="tab"]'))
        const target = tabs[${tabIdx}]
        if (!target) throw new Error('Missing tab index ${tabIdx}')
        const titleText = (target.getAttribute('aria-label') || target.textContent || '').trim()
        const prevPath = document.querySelector('[data-document-path]')?.getAttribute('data-document-path') || ''
        const t0 = performance.now()
        target.click()

        const uiMs = await new Promise((resolve, reject) => {
          const deadline = setTimeout(() => { observer.disconnect(); reject(new Error('Tab selection timeout')) }, 5000)
          const check = () => {
            if (target.getAttribute('aria-selected') === 'true') {
              clearTimeout(deadline)
              observer.disconnect()
              requestAnimationFrame(() => resolve(performance.now() - t0))
              return true
            }
            return false
          }
          const observer = new MutationObserver(check)
          observer.observe(target, { attributes: true, attributeFilter: ['aria-selected'] })
          check()
        })

        const docReadyMs = await new Promise((resolve, reject) => {
          const deadline = setTimeout(() => { observer.disconnect(); reject(new Error('Document ready timeout')) }, 5000)
          const check = () => {
            const panel = document.querySelector('[data-document-path]')
            const path = panel?.getAttribute('data-document-path') || ''
            const loading = panel?.getAttribute('data-document-loading')
            if (panel && path !== prevPath && loading === 'false') {
              clearTimeout(deadline)
              observer.disconnect()
              requestAnimationFrame(() => resolve(performance.now() - t0))
              return true
            }
            return false
          }
          const root = document.querySelector('[data-document-path]')?.parentElement || document.body
          const observer = new MutationObserver(check)
          observer.observe(root, { attributes: true, subtree: true, childList: true, attributeFilter: ['data-document-path', 'data-document-loading'] })
          check()
        })

        return { uiMs, docReadyMs }
      })()`,
    )
  }

  // Warm all 12 tabs before heap snapshot
  for (let i = 0; i < TAB_COUNT; i += 1) {
    await switchOneTabInPage(i)
  }
  await sleep(350)
  const baseline = await heapUsed(live)

  const uiDurations: number[] = []
  const docReadyDurations: number[] = []
  let prevIdx = TAB_COUNT - 1
  for (let i = 0; i < LOOPS; i += 1) {
    let tabIdx = (i * 5 + 3) % TAB_COUNT
    if (tabIdx === prevIdx) tabIdx = (tabIdx + 1) % TAB_COUNT
    prevIdx = tabIdx
    const { uiMs, docReadyMs } = await switchOneTabInPage(tabIdx)
    uiDurations.push(uiMs)
    docReadyDurations.push(docReadyMs)
  }

  await sleep(400)
  const after = await heapUsed(live)
  const deltaPct = baseline > 0 ? ((after - baseline) / baseline) * 100 : 0
  const tabUiP50Ms = percentile(uiDurations, 0.5)
  const tabUiP95Ms = percentile(uiDurations, 0.95)
  const tabUiMaxMs = Math.max(...uiDurations)
  const docReadyP50Ms = percentile(docReadyDurations, 0.5)
  const docReadyP95Ms = percentile(docReadyDurations, 0.95)
  const docReadyMaxMs = Math.max(...docReadyDurations)

  return {
    openTabs: TAB_COUNT,
    tabUiP50Ms: Number(tabUiP50Ms.toFixed(1)),
    tabUiP95Ms: Number(tabUiP95Ms.toFixed(1)),
    tabUiMaxMs: Number(tabUiMaxMs.toFixed(1)),
    docReadyP50Ms: Number(docReadyP50Ms.toFixed(1)),
    docReadyP95Ms: Number(docReadyP95Ms.toFixed(1)),
    docReadyMaxMs: Number(docReadyMaxMs.toFixed(1)),
    baselineMb: Number((baseline / 1e6).toFixed(2)),
    afterMb: Number((after / 1e6).toFixed(2)),
    deltaPct: Number(deltaPct.toFixed(2)),
    passLatency: docReadyP95Ms <= TARGET_DOC_SWITCH_P95_MS,
    passMemory: deltaPct <= TARGET_LEAK_PCT,
  }
}

async function main() {
  const sessionApp = await launchApp(FIXTURE)
  let longSessionSwitches: SwitchReport['longSessionSwitches']
  try {
    longSessionSwitches = await measureLongSessionSwitches(sessionApp)
  } finally {
    await sessionApp.close()
  }

  const tabApp = await launchApp(FIXTURE)
  let multiTabSwitches: SwitchReport['multiTabSwitches']
  try {
    multiTabSwitches = await measureMultiTabSwitches(tabApp)
  } finally {
    await tabApp.close()
  }

  const report: SwitchReport = {
    loops: LOOPS,
    longSessionSwitches,
    multiTabSwitches,
  }

  const resultsDir = process.env.PERF_RESULTS_DIR ?? join(import.meta.dirname, 'results')
  mkdirSync(resultsDir, { recursive: true })
  const outPath = join(resultsDir, `right-sidebar-switch-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  writeFileSync(outPath, JSON.stringify(report, null, 2))
  console.log('=== 100-switch regression report ===')
  console.log(JSON.stringify(report, null, 2))
  console.log('report:', outPath)

  if (
    !longSessionSwitches.passLatency
    || !longSessionSwitches.passMemory
    || !multiTabSwitches.passLatency
    || !multiTabSwitches.passMemory
  ) {
    process.exitCode = 1
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
