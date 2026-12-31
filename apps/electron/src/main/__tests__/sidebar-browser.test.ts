import { expect, test } from 'bun:test'
import { GuestLifecycle, allowSidebarURL, prepareSidebarGuest } from '../sidebar-browser'
import { SIDEBAR_BROWSER_PARTITION } from '../../shared/sidebar-browser'

test('only accepts blank guests in the browser partition and strips unsafe preferences', () => {
  const params = { src: 'about:blank', partition: SIDEBAR_BROWSER_PARTITION }
  for (const override of [{ partition: '' }, { src: 'https://example.org' }, { webpreferences: 'sandbox=no' }, { blinkfeatures: 'WebUSB' }]) {
    expect(prepareSidebarGuest({}, { ...params, ...override }, '/app/guest.cjs')).toBe(false)
  }
  const prefs = { preload: '/from-the-webview', nodeIntegration: true, webSecurity: false }
  expect(prepareSidebarGuest(prefs, params, '/app/guest.cjs')).toBe(true)
  expect(prefs.preload).toBe('/app/guest.cjs')
  expect(prefs).toMatchObject({
    sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    webviewTag: false, partition: SIDEBAR_BROWSER_PARTITION,
  })
  for (const url of ['file:///tmp/page', 'craftagents://open', 'javascript:void(0)', 'about:config', 'invalid']) {
    expect(allowSidebarURL(url)).toBe(false)
  }
  expect(allowSidebarURL('https://example.org')).toBe(true)
})

test('an activation racing with freeze waits for thaw, disposal cancels idle work', async () => {
  const states: string[] = []
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const lifecycle = new GuestLifecycle(async state => {
    states.push(state)
    started.resolve()
    await finish.promise
  }, error => { throw error }, 5)
  await lifecycle.touch(false)
  await started.promise
  const ready = lifecycle.touch(true)
  finish.resolve()
  await ready
  expect(states).toEqual(['frozen', 'active'])
  await lifecycle.touch(false)
  lifecycle.dispose()
  await Bun.sleep(20)
  expect(states).toHaveLength(2)
})
