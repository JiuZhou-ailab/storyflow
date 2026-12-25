import { expect, test } from 'bun:test'
import { build } from 'esbuild'
import { resolve, join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { launchApp, evalOn, waitFor } from '../../../../../../../e2e/perf/launch'

// Run after bun run electron:build: bun test ./apps/electron/src/renderer/components/app-shell/__tests__/activity-rail-requests.e2e.ts
// Real React effects and DOM; the iframe replaces Electron IPC and omits unrelated settings pages.
test('ActivityRail preserves scoped loads and supports session navigation and keyboard controls', async () => {
  const root = resolve(import.meta.dirname, '../../../../../../..')
  const fixture = mkdtempSync(join(tmpdir(), 'rail-fixture-'))
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
  const probe = join(import.meta.dirname, 'activity-rail-requests.probe.tsx')
  // Bundle once so dependency discovery cannot reload the frame mid-interaction.
  const bundle = await build({
    entryPoints: [probe], tsconfig: join(root, 'apps/electron/tsconfig.json'),
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.png': 'dataurl', '.css': 'empty', '.svg': 'dataurl' },
    plugins: [{ name: 'rail-regression', setup(builder) {
      builder.onResolve({ filter: /^\.\/settings-pages$/ }, () => ({ path: 'settings', namespace: 'stub' }))
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const getSettingsPageComponent = () => null' }))
    } }],
  })
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/probe.js') return new Response(bundle.outputFiles[0]!.text, { headers: { 'Content-Type': 'text/javascript' } })
      const html = path === '/frame'
        ? '<div id="root"></div><script src="/probe.js"></script>'
        : '<script>addEventListener("message",e=>{if(e.data.railProbe)window.__railProbe=e.data.railProbe})</script><iframe src="/frame"></iframe>'
      return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    },
  })
  let app: Awaited<ReturnType<typeof launchApp>> | undefined
  try {
    app = await launchApp(fixture)
    const rail = '[data-testid="activity-rail"]'
    const navigator = '[data-panel-role="navigator"]'
    await waitFor(app, `document.querySelector('${rail}') && location.search.includes('allSessions%2Fsession')`)
    await evalOn(app, `document.querySelector('${rail} nav .lucide-list-filter').closest('button').click()`)
    await waitFor(app, `document.querySelector('${navigator} [data-session-id]')`)
    expect(await evalOn<boolean>(app, `!!document.querySelector('${navigator} .lucide-list-filter')`)).toBe(true)

    // Archive an inactive session from the actual rail, then undo from the archive list.
    await evalOn(app, `document.querySelector('[data-testid="activity-projects"] button[aria-expanded="false"]')?.click()`)
    const archiveAction = '[data-testid="activity-projects"] [data-session-action="archive"]'
    await waitFor(app, `document.querySelectorAll('${archiveAction}').length >= 2`)
    const archivedId = await evalOn(app, `(() => {
      const button = [...document.querySelectorAll('${archiveAction}')].at(-1)
      const id = button.closest('[data-session-id]').dataset.sessionId
      button.click()
      return id
    })()`)
    await waitFor(app, `document.querySelector('[data-sonner-toast] [data-button]')`)
    await evalOn(app, `document.querySelector('${rail} nav .lucide-archive').closest('button').click()`)
    await waitFor(app, `document.querySelector('${navigator} [data-session-id="${archivedId}"]')`)
    await evalOn(app, `document.querySelector('[data-sonner-toast] [data-button]').click()`)
    await waitFor(app, `document.querySelector('${rail} [data-session-id="${archivedId}"]')`)

    await evalOn(app, `document.querySelector('${rail} [data-session-id="${archivedId}"] > button').click()`)
    await waitFor(app, `location.search.includes('session%2F${archivedId}')`)
    await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 580, height: 800, deviceScaleFactor: 1, mobile: false }, app.sid)
    const back = '[data-panel-role="content"] .panel-header-btn .lucide-chevron-left'
    await waitFor(app, `document.querySelector('${back}')`)
    await evalOn(app, `document.querySelector('${back}').closest('button').click()`)
    await waitFor(app, `document.querySelector('${navigator}').offsetWidth === 580 && document.querySelector('${navigator} [data-session-id]')`)
    expect(await evalOn<number>(app, `document.querySelector('[data-panel-role="content-scroll"]').offsetWidth`)).toBe(0)
    await app.cdp.send('Emulation.clearDeviceMetricsOverride', {}, app.sid)

    await app.cdp.send('Page.navigate', { url: server.url.href }, app.sid)
    await waitFor(app, '!!window.__railProbe', 60000, 'ActivityRail React probe')
    const result = await evalOn(app, 'window.__railProbe')
    expect(result.error).toBeUndefined()
    expect(result.result?.pinnedVisible).toBe(true)
  } finally {
    await app?.close()
    server.stop(true)
    rmSync(fixture, { recursive: true, force: true })
  }
}, 90000)
