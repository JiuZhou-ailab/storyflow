// input: Vite-built RightWorkspaceSplitHost probe inside real Electron Chromium
// output: End-to-end verification of full-view toggle, outward drag-collapse, and narrow-window yield order
// pos: Real DOM/CDP regression test for issue #369 items 2 and 3

import { expect, test } from 'bun:test'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createServer } from 'node:http'
import { resolve, join, extname } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { launchApp, evalOn, waitFor } from '../../../../../../../e2e/perf/launch'

const SHOTS_DIR = process.env.CRAFT_E2E_SCREENSHOTS || ''

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

async function captureShot(app: Awaited<ReturnType<typeof launchApp>>, name: string) {
  if (!SHOTS_DIR) return
  mkdirSync(SHOTS_DIR, { recursive: true })
  const shot = await app.cdp.send('Page.captureScreenshot', { format: 'png' }, app.sid) as { data: string }
  writeFileSync(join(SHOTS_DIR, name), Buffer.from(shot.data, 'base64'))
}

test('RightWorkspaceSplitHost supports full-view toggle, outward drag-collapse, and narrow-window yield chain', async () => {
  const root = resolve(import.meta.dirname, '../../../../../../..')
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'right-host-vite-')))
  const entryHtmlDir = join(workDir, 'src')
  const outDir = join(workDir, 'dist')
  const fixture = mkdtempSync(join(tmpdir(), 'right-host-fixture-'))
  mkdirSync(entryHtmlDir, { recursive: true })

  const probe = join(import.meta.dirname, 'right-workspace-host.probe.tsx')
  writeFileSync(
    join(entryHtmlDir, 'index.html'),
    `<!doctype html><html><body class="m-0 overflow-hidden"><div id="root"></div><script type="module" src="${probe}"></script></body></html>`,
  )

  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], {
    cwd: root,
    stdio: 'pipe',
  })

  await build({
    configFile: false,
    root: entryHtmlDir,
    base: '/',
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': resolve(root, 'apps/electron/src/renderer'),
        '@config': resolve(root, 'packages/shared/src/config'),
        react: resolve(root, 'node_modules/react'),
        'react-dom': resolve(root, 'node_modules/react-dom'),
      },
      dedupe: ['react', 'react-dom'],
    },
    build: {
      outDir,
      emptyOutDir: true,
    },
    logLevel: 'silent',
  })

  const server = createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0]
    const filePath = reqPath === '/' || reqPath === '/index.html'
      ? join(outDir, 'index.html')
      : join(outDir, reqPath.replace(/^\/+/, ''))
    if (!existsSync(filePath)) {
      res.statusCode = 404
      res.end('Not found')
      return
    }
    res.setHeader('content-type', MIME[extname(filePath)] ?? 'application/octet-stream')
    res.end(readFileSync(filePath))
  })

  let app: Awaited<ReturnType<typeof launchApp>> | undefined
  try {
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const address = server.address() as { port: number }
    app = await launchApp(fixture)
    await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 2, mobile: false }, app.sid)
    await app.cdp.send('Page.navigate', { url: `http://127.0.0.1:${address.port}/index.html` }, app.sid)
    await waitFor(app, '!!window.__rightHostReady && !!document.querySelector(\'[data-testid="right-workspace-split-host"]\')', 30_000, 'RightWorkspaceSplitHost mounted')
    const probeError = await evalOn<string | undefined>(app, 'window.__rightHostError')
    expect(probeError).toBeUndefined()

    // 1. Initial wide state: split view with left directory + right content + chat
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.yieldStage === "expanded"', 5_000, 'Wide state expanded')
    // Record [data-testid="right-workspace-body"] node reference and increment stateful child twice (P1-1 keepAlive verification)
    await evalOn(app, `(() => {
      window.__savedBodyNode = document.querySelector('[data-testid="right-workspace-body"]')
      document.querySelector('[data-testid="probe-stateful-inc"]').click()
      document.querySelector('[data-testid="probe-stateful-inc"]').click()
    })()`)
    await waitFor(app, 'document.querySelector(\'[data-testid="probe-stateful-count"]\')?.textContent === "2"', 5_000, 'Stateful child counter incremented to 2')
    expect(await evalOn<number>(app, 'window.__rightBodyMountCount')).toBe(1)
    await captureShot(app, 'after-04-right-workspace-split.png')

    // 2. One-click maximize -> fills main area, hides chat, shows "返回对话" entry, reversible
    await evalOn(app, 'document.querySelector(\'[data-testid="right-workspace-maximize-toggle"]\').click()')
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.maximized === "true"', 5_000, 'Maximized active')
    const maxMetrics = await evalOn<{ paneWidth: number; chatHidden: boolean; hasReturn: boolean }>(app, `(() => {
      const pane = document.querySelector('[data-testid="right-workspace-pane"]')
      const chat = document.querySelector('[data-testid="right-workspace-chat-pane"]')
      const ret = document.querySelector('[data-testid="right-workspace-return-to-chat"]')
      return {
        paneWidth: Math.round(pane.getBoundingClientRect().width),
        chatHidden: getComputedStyle(chat).display === 'none',
        hasReturn: !!ret,
      }
    })()`)
    expect(maxMetrics.paneWidth).toBe(1200)
    expect(maxMetrics.chatHidden).toBe(true)
    expect(maxMetrics.hasReturn).toBe(true)
    await captureShot(app, 'after-05-right-workspace-maximized.png')

    // Return to chat via "返回对话" button -> restores split view
    await evalOn(app, 'document.querySelector(\'[data-testid="right-workspace-return-to-chat"]\').click()')
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.maximized === "false"', 5_000, 'Returned to split view')
    const restoredChat = await evalOn<boolean>(app, 'getComputedStyle(document.querySelector(\'[data-testid="right-workspace-chat-pane"]\')).display !== "none"')
    expect(restoredChat).toBe(true)

    // 3. Narrow window yield order: expanded (1200) -> directory-collapsed (960) -> right-pane-shrunk (760) -> right-pane-collapsed (600)
    await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 960, height: 800, deviceScaleFactor: 2, mobile: false }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.yieldStage === "directory-collapsed"', 5_000, 'Stage 1: directory-collapsed')

    await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 800, deviceScaleFactor: 2, mobile: false }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.yieldStage === "right-pane-shrunk"', 5_000, 'Stage 2: right-pane-shrunk')

    await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 800, deviceScaleFactor: 2, mobile: false }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.yieldStage === "right-pane-collapsed"', 5_000, 'Stage 3: right-pane-collapsed')

    // P1-1 shortcut guard: Cmd/Ctrl+W while right pane is hidden must NOT close any tab
    const modifiers = process.platform === 'darwin' ? 4 : 2
    await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', code: 'KeyW', modifiers }, app.sid)
    await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', code: 'KeyW', modifiers }, app.sid)
    expect(await evalOn<number>(app, 'document.querySelectorAll(\'[role="tab"]\').length')).toBe(12)

    // P1-2 regression: clicking Expand while auto-collapsed at 600px opens full-view instead of flipping user preference to collapsed;
    // returning to chat restores 600px auto-collapsed, and widening back to 1200px automatically restores split view!
    await evalOn(app, 'document.querySelector(\'[data-testid="right-workspace-expand-button"]\').click()')
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.yieldStage === "maximized"', 5_000, 'P1-2: 600px expand enters maximized')
    expect(await evalOn<string | undefined>(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.userRightVisible')).toBe('true')
    await evalOn(app, 'document.querySelector(\'[data-testid="right-workspace-return-to-chat"]\').click()')
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.yieldStage === "right-pane-collapsed"', 5_000, 'P1-2: return to chat restores 600px collapsed')

    // Widening back restores expanded split view AND exact same right-workspace-body DOM node (===) with intact local state!
    await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 2, mobile: false }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.yieldStage === "expanded"', 5_000, 'Restored expanded when widened')
    const afterNarrowCycle = await evalOn<{ sameNode: boolean; mounts: number; counter: string | null }>(app, `({
      sameNode: document.querySelector('[data-testid="right-workspace-body"]') === window.__savedBodyNode,
      mounts: window.__rightBodyMountCount,
      counter: document.querySelector('[data-testid="probe-stateful-count"]')?.textContent ?? null,
    })`)
    expect(afterNarrowCycle).toEqual({ sameNode: true, mounts: 1, counter: '2' })

    // 4. Dragging resize sash outward past minWidth auto-collapses right pane, expand button restores it WITH same DOM node & local state!
    const sash = await evalOn<{ x: number; y: number }>(app, `(() => {
      const r = document.querySelector('[data-testid="right-workspace-resize-sash"]').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sash.x, y: sash.y, button: 'left', clickCount: 1 }, app.sid)
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1000, y: sash.y, button: 'left' }, app.sid)
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1000, y: sash.y, button: 'left' }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible === "false"', 5_000, 'Outward drag collapsed right pane')

    await evalOn(app, 'document.querySelector(\'[data-testid="right-workspace-expand-button"]\').click()')
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible === "true"', 5_000, 'Re-expanded after drag collapse')
    const afterDragCycle = await evalOn<{ sameNode: boolean; mounts: number; counter: string | null }>(app, `({
      sameNode: document.querySelector('[data-testid="right-workspace-body"]') === window.__savedBodyNode,
      mounts: window.__rightBodyMountCount,
      counter: document.querySelector('[data-testid="probe-stateful-count"]')?.textContent ?? null,
    })`)
    expect(afterDragCycle).toEqual({ sameNode: true, mounts: 1, counter: '2' })

    // P1-1 shortcut check when visible again: Cmd/Ctrl+W closes one active tab (12 -> 11)
    await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', code: 'KeyW', modifiers }, app.sid)
    await app.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', code: 'KeyW', modifiers }, app.sid)
    await waitFor(app, 'document.querySelectorAll(\'[role="tab"]\').length === 11', 5_000, 'Cmd/Ctrl+W works once right pane is visible')

    // 5. P2 outer-total first-step drag regression: [total=680, dir=220] -> left 1,2,3px must yield [681,220], [682,220], [683,220] (never jumping to [461,0])
    await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 2, mobile: false }, app.sid)
    await app.cdp.send('Page.navigate', { url: `http://127.0.0.1:${address.port}/index.html?widthModel=outer-total&defaultWidth=680` }, app.sid)
    await waitFor(app, '!!window.__rightHostReady && Math.round(document.querySelector(\'[data-testid="right-workspace-pane"]\')?.getBoundingClientRect().width || 0) === 680', 10_000, 'outer-total mounted at 680')

    const readOuterAndDirWidths = () => evalOn<{ pane: number; dir: number }>(app!, `({
      pane: Math.round(document.querySelector('[data-testid="right-workspace-pane"]').getBoundingClientRect().width),
      dir: Math.round(document.querySelector('[data-testid="right-workspace-directory-pane"]').getBoundingClientRect().width),
    })`)

    expect(await readOuterAndDirWidths()).toEqual({ pane: 680, dir: 220 })
    const outerSash = await evalOn<{ x: number; y: number }>(app, `(() => {
      const r = document.querySelector('[data-testid="right-workspace-resize-sash"]').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)

    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: outerSash.x, y: outerSash.y, button: 'left', clickCount: 1 }, app.sid)
    for (const step of [1, 2, 3]) {
      await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: outerSash.x - step, y: outerSash.y, button: 'left' }, app.sid)
      expect(await readOuterAndDirWidths()).toEqual({ pane: 680 + step, dir: 220 })
    }
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outerSash.x - 3, y: outerSash.y, button: 'left' }, app.sid)
    expect(await readOuterAndDirWidths()).toEqual({ pane: 683, dir: 220 })

    // P2 regression: continuous mousemove passing through valid widths (650..320) into previewCollapse (280)
    // must still restore the pre-drag 683px two-column width on release & reopen.
    const sashBeforeContinuousCollapse = await evalOn<{ x: number; y: number }>(app, `(() => {
      const r = document.querySelector('[data-testid="right-workspace-resize-sash"]').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sashBeforeContinuousCollapse.x, y: sashBeforeContinuousCollapse.y, button: 'left', clickCount: 1 }, app.sid)
    for (const targetWidth of [650, 640, 560, 480, 400, 320, 310, 300, 280]) {
      const moveX = sashBeforeContinuousCollapse.x + (683 - targetWidth)
      await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: moveX, y: sashBeforeContinuousCollapse.y, button: 'left' }, app.sid)
    }
    await waitFor(app, '!!document.querySelector(\'[data-testid="right-workspace-collapse-hint"]\')', 5_000, 'outer-total shows release-to-collapse hint at 280px after continuous moves')
    expect(await evalOn<string | undefined>(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible')).toBe('true')
    const previewReleaseX = sashBeforeContinuousCollapse.x + (683 - 280)
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: previewReleaseX, y: sashBeforeContinuousCollapse.y, button: 'left' }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible === "false"', 5_000, 'outer-total preview-zone release collapsed right pane')
    await evalOn(app, 'document.querySelector(\'[data-testid="right-workspace-expand-button"]\').click()')
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible === "true"', 5_000, 'outer-total restored after preview-zone release collapse')
    expect(await readOuterAndDirWidths()).toEqual({ pane: 683, dir: 220 })

    // Drag continuously into previewCollapse zone (~280px), then drag back left (~350px) -> hint clears and mouseup stays open at 350px!
    const sashAt683 = await evalOn<{ x: number; y: number }>(app, `(() => {
      const r = document.querySelector('[data-testid="right-workspace-resize-sash"]').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sashAt683.x, y: sashAt683.y, button: 'left', clickCount: 1 }, app.sid)
    for (const targetWidth of [650, 560, 440, 320, 280]) {
      await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sashAt683.x + (683 - targetWidth), y: sashAt683.y, button: 'left' }, app.sid)
    }
    await waitFor(app, '!!document.querySelector(\'[data-testid="right-workspace-collapse-hint"]\')', 5_000, 'Collapse hint visible in preview zone')
    for (const targetWidth of [300, 350]) {
      await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sashAt683.x + (683 - targetWidth), y: sashAt683.y, button: 'left' }, app.sid)
    }
    await waitFor(app, '!document.querySelector(\'[data-testid="right-workspace-collapse-hint"]\')', 5_000, 'Collapse hint cleared when dragging back above preview threshold')
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sashAt683.x + (683 - 350), y: sashAt683.y, button: 'left' }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible === "true"', 5_000, 'Drag-back cancel keeps right pane open')
    expect(await evalOn<number>(app, 'Math.round(document.querySelector(\'[data-testid="right-workspace-pane"]\').getBoundingClientRect().width)')).toBe(350)

    // Drag outward continuously past collapse threshold (320 - 64 = 256) and verify expand restores 350px
    const sashAt350 = await evalOn<{ x: number; y: number }>(app, `(() => {
      const r = document.querySelector('[data-testid="right-workspace-resize-sash"]').getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sashAt350.x, y: sashAt350.y, button: 'left', clickCount: 1 }, app.sid)
    for (const targetWidth of [330, 310, 290, 250]) {
      await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sashAt350.x + (350 - targetWidth), y: sashAt350.y, button: 'left' }, app.sid)
    }
    await app.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sashAt350.x + (350 - 250), y: sashAt350.y, button: 'left' }, app.sid)
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible === "false"', 5_000, 'outer-total outward drag collapsed right pane')
    await evalOn(app, 'document.querySelector(\'[data-testid="right-workspace-expand-button"]\').click()')
    await waitFor(app, 'document.querySelector(\'[data-testid="right-workspace-split-host"]\')?.dataset.rightVisible === "true"', 5_000, 'outer-total restored after drag collapse')
    expect(await evalOn<number>(app, 'Math.round(document.querySelector(\'[data-testid="right-workspace-pane"]\').getBoundingClientRect().width)')).toBe(350)
  } finally {
    await app?.close()
    server.close()
    rmSync(workDir, { recursive: true, force: true })
    rmSync(fixture, { recursive: true, force: true })
  }
}, 90_000)
