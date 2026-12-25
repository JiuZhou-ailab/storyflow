// Run after electron:build. Exercise AppShell, the real preload and main-process guest registry.
import { rendererLanguage } from './renderer-language'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openFixtureProjectExpression } from '../perf/navigation'
import { evalOn, launchApp, waitFor, type LaunchedApp } from '../perf/launch'

const fixture = mkdtempSync(join(tmpdir(), 'storyflow-sidebar-browser-'))
let app: LaunchedApp | undefined

try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.05'])
  app = await launchApp(fixture)
  // Auto-attach also sees webview targets. Keep driving the original app renderer.
  const live = { ...app, sid: app.sid }
  const { t } = await rendererLanguage(live)
  const click = async (selector: string) => {
    const button = `document.querySelector(${JSON.stringify(selector)})`
    await waitFor(live, `${button} && !${button}.disabled`)
    await evalOn(live, `${button}.click()`)
  }
  const resize = (width: number) => live.cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height: 800, deviceScaleFactor: 1, mobile: false,
  }, live.sid)
  await resize(1280)
  await waitFor(live, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b => /继续使用|Continue/.test(b.textContent))?.click()`)
  await waitFor(live, `document.querySelector('button[data-testid="expand-right-workspace"], [data-panel-role="document"]')`)
  await evalOn(live, `document.querySelector('button[data-testid="expand-right-workspace"]')?.click()`)
  await click('[data-capability="browser"]')
  const guest = 'document.querySelector("[data-capability-panel=browser] webview")'
  await waitFor(live, `${guest}?.getWebContentsId()`)
  const id = await evalOn<number>(live, `${guest}.getWebContentsId()`)
  const instance = `sidebar-${id}`
  const panes = 'window.electronAPI.browserPane'
  type Tab = { id: string, isVisible: boolean, boundSessionId: string | null }
  async function waitForTab(predicate: (tab: Tab) => boolean): Promise<Tab> {
    for (let i = 0; i < 100; i++) {
      const tabs = await evalOn<Tab[]>(live, `${panes}.list()`)
      const match = tabs.find(predicate)
      if (match) return match
      await delay(50)
    }
    throw new Error(`Missing browser tab for ${predicate} in ${JSON.stringify(await evalOn(live, `${panes}.list()`))}`)
  }
  const waitForVisibility = (visible: boolean) => waitForTab(t => t.id === instance && t.isVisible === visible)
  const { boundSessionId: sessionId } = await waitForVisibility(true)
  assert.ok(sessionId)
  const sessionTarget = () => evalOn<string>(live, `${panes}.create({ bindToSessionId: ${JSON.stringify(sessionId)} })`)
  // This uses the same createForSession resolution as browser_tool.
  assert.equal(await sessionTarget(), instance)
  await click(`[data-capability-panel=browser] button[title=${JSON.stringify(t('browser.newTab'))}]`)
  await waitForVisibility(false)
  const second = await waitForTab(t => t.isVisible && t.id !== instance && t.boundSessionId === sessionId)
  assert.equal(await sessionTarget(), second.id)
  await click('[data-capability-panel=browser] button[aria-pressed="false"]')
  await waitForVisibility(true)
  await click('[data-capability=files]')
  await waitForVisibility(false)
  await evalOn(live, `${panes}.focus("${instance}")`)
  await waitForVisibility(true)
  await click('[data-panel-role=right-workspace-header] button[aria-expanded=true]')
  await waitForVisibility(false)
  await click('button[data-testid="expand-right-workspace"]')
  await waitForVisibility(true)
  const conversations = '[data-testid="activity-project-conversations"]'
  if (!await evalOn(live, `document.querySelector('${conversations}') !== null`)) {
    await evalOn(live, openFixtureProjectExpression('writing'))
  }
  await click(`${conversations} [data-session-id]:not([data-session-id="${sessionId}"]) button`)
  await waitForVisibility(false)
  const other = await waitForTab(t => t.isVisible && !!t.boundSessionId && t.boundSessionId !== sessionId)
  await evalOn(live, `${panes}.focus("${instance}")`)
  await waitForTab(t => t.id === other.id && t.isVisible)
  await click(`${conversations} [data-session-id="${sessionId}"] button`)
  await waitForVisibility(true)
  await resize(600)
  await waitForVisibility(false)
  await resize(1280)
  await waitForVisibility(true)
  assert.equal(await evalOn(live, `${guest}.getWebContentsId()`), id)
  assert.equal(await sessionTarget(), instance)
  console.log('PASS', instance, sessionId, 'registered, retargeted and retained')
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
