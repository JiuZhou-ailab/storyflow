// Real desktop action registry and Chromium keyboard navigation, with only the Host scripted.
import { beforeAll, expect, test } from 'bun:test'
import { runAppWindow } from './run-app-window'

const outcomes = { permission: 'false', admin: 'false', credential: 'x', question: 'A' }
const starts = ['composer', 'list']
const layouts = ['browser', 'diff', 'shrink', 'narrow']
const mainScript = (dir: string) => `
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
app.setPath('userData', ${JSON.stringify(dir)} + '/profile')
app.on('window-all-closed', () => {})
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const mod = process.platform === 'darwin' ? 'meta' : 'control'

async function check(kind, start) {
  const win = new BrowserWindow({ show: false, width: start === 'narrow' ? 640 : 1300, height: 840,
    webPreferences: { sandbox: true, backgroundThrottling: false, partition: kind + start } })
  const wc = win.webContents
  const read = code => wc.executeJavaScript(code)
  const focus = () => read(\`(() => {
    const el = document.activeElement
    if (el.matches('[role=group][aria-label]:not([aria-label=""])[tabindex="-1"]') && el.closest('.input-container')) return 'card'
    if (el.matches('[role=textbox]')) return 'composer'
    if (el.closest('[data-focus-zone=navigator]')) return 'list'
    if (el === document.body) return 'body'
    if (el.type === 'checkbox') return 'choice'
    if (el.tagName === 'INPUT') return el.name || el.type
    return el.innerText.slice(0, 40)
  })()\`)
  const key = async (keyCode, ...modifiers) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    const character = { Enter: '\\r', Space: ' ', X: 'x' }[keyCode]
    if (character) wc.sendInputEvent({ type: 'char', keyCode: character })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await wait(70)
    return focus()
  }
  try {
    await win.loadFile(${JSON.stringify(dir)} + '/index.html', {
      query: { workspaceId: 'demo-project', ws: 'demo-project', route: 'allSessions/session/chat' },
    })
    // The shared App harness omits styles. Chromium includes scrollable
    // previews in Tab order, so exercise a real overflow box here.
    await wc.insertCSS('.hidden {display:none} .invisible {visibility:hidden} .overflow-y-auto {overflow-y:auto} .max-h-24 {max-height:12px}')
    wc.debugger.attach()
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    const wide = start === 'browser' || start === 'diff'
    if (wide) await read('prepareWorkspace()')
    await read("runScenario('keyboard')")
    if (start === 'fade') {
      assert.equal(await key('3', mod), 'composer')
      return await read(\`new Promise((resolve, reject) => {
        const editor = document.activeElement
        const box = editor.closest('.input-container')
        const observer = new MutationObserver(() => {
          observer.disconnect()
          box.focus()
          editor.focus()
          resolve(editor.isConnected && document.activeElement === box)
        })
        observer.observe(box, { attributes: true, attributeFilter: ['data-structured-input'] })
        showRequest('admin').catch(reject)
      })\`)
    }
    if (${JSON.stringify(layouts)}.includes(start)) {
      if (wide) await read('switchWorkspaceTab(' + JSON.stringify(start) + ')')
      await read("showRequest('permission')")
      if (start === 'shrink') win.setSize(640, 840)
      if (!wide) await read('waitForCompactChat()')
      const exit = async backwards => {
        assert.equal(await key('3', mod), 'card')
        assert.equal(await key('Tab'), 'Allow')
        if (!backwards) {
          assert.equal(await key('Tab'), 'Allow All')
          assert.equal(await key('Tab'), 'Deny')
        }
        await read("window.addEventListener('keydown', e => window.lastKey = e, {capture:true, once:true})")
        const destination = await key('Tab', ...(backwards ? ['shift'] : []))
        if (wide) {
          assert.equal(await read('document.activeElement.checkVisibility({opacityProperty:true, visibilityProperty:true})'), true)
          return destination
        }
        return read(\`!lastKey.defaultPrevented && !document.activeElement.closest('[data-structured-input], [data-panel-role=navigator]')
          && document.activeElement.checkVisibility({opacityProperty:true, visibilityProperty:true})\`)
      }
      return [await exit(false), await exit(true)]
    }
    if (start === 'split') {
      await read('openSecondPanel()')
      assert.equal(await key('3', mod), 'composer')
      await read("showRequest('credential')")
      assert.equal(await focus(), 'composer')
      await read("showRequest('admin', 'elsewhere')")
      assert.equal(await key('3', mod), 'card')
      return await key('Tab')
    }
    assert.equal(await key(start === 'composer' ? '3' : '2', mod), start)
    await read('showRequest(' + JSON.stringify(kind) + ')')
    const initial = await focus()
    const entry = await key('Tab')
    assert.deepEqual([initial, entry], [start === 'composer' ? 'body' : 'list', 'card'])
    assert.equal(await key('Enter'), 'card')
    assert.deepEqual(await read('replies'), [])
    let current = await key('Tab')
    if (kind === 'credential') {
      assert.equal(current, 'credential')
      await key('X')
      current = await key('Tab')
      assert.equal(current, 'Save')
    } else if (kind === 'question') {
      for (let i = 0; i < 4 && current !== 'choice'; i++) current = await key('Tab')
      assert.equal(current, 'choice')
      await key('Space')
      assert.equal(await key('Tab'), 'text')
      assert.equal(await key('Tab'), 'Submit')
    } else {
      assert.equal(current, kind === 'admin' ? 'Approve' : 'Allow')
      assert.equal(await key('Tab', 'shift'), 'list')
      assert.equal(await key('Tab', 'shift'), 'card')
      assert.equal(await key('Tab'), current)
      if (kind === 'permission') assert.equal(await key('Tab'), 'Allow All')
      assert.equal(await key('Tab'), kind === 'admin' ? 'Cancel' : 'Deny')
      if (kind === 'admin') await key('Tab')
      assert.equal(await key('Tab'), 'list')
      assert.equal(await key('3', mod), 'card')
      await key('Tab')
      if (kind === 'permission') await key('Tab')
      await key('Tab')
    }
    await key('Enter')
    await wait(500)
    assert.equal(await read('replies.length'), 1)
    assert.equal(await key('3', mod), 'composer')
    return await read('replies')
  } catch (error) {
    return error.stack + ' at ' + await focus()
  } finally {
    win.destroy()
  }
}

app.whenReady().then(async () => {
  const results = { fade: await check('admin', 'fade') }
  for (const layout of ${JSON.stringify(layouts)}) results[layout] = await check('permission', layout)
  results.split = await check('admin', 'split')
  for (const kind of ${JSON.stringify(Object.keys(outcomes))}) {
    for (const start of ${JSON.stringify(starts)}) results[kind + start] = await check(kind, start)
  }
  console.log('RESULT:' + JSON.stringify(results))
  app.quit()
}).catch(error => { console.error(error); app.exit(1) })
`

let results: Record<string, unknown>
beforeAll(async () => {
  results = await runAppWindow(mainScript)
}, 160_000)

for (const [kind, outcome] of Object.entries(outcomes)) {
  test.each(starts)(kind + ' keyboard entry and response from %s', start => {
    expect(results[kind + start]).toEqual([kind + ':' + outcome])
  })
}

test('a background request spares the active editor and only the active panel gets keyboard entry', () => {
  expect(results.split).toBe('Approve')
})

test.each(layouts)('keyboard exit in both directions in %s layout', layout => {
  expect(results[layout]).toEqual(layout === 'browser' || layout === 'diff' ? ['list', 'list'] : [true, true])
})

test('the outgoing editor cannot take focus during the fade', () => {
  expect(results.fade).toBe(true)
})
