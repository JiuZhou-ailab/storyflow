import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchApp, evalOn, waitFor, type LaunchedApp } from '../perf/launch'

const fixture = mkdtempSync(join(tmpdir(), 'session-labels-'))
let app: LaunchedApp | undefined
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'])
  const ws = JSON.parse(readFileSync(join(fixture, 'config.json'), 'utf8')).workspaces[0]
  const state = join(ws.rootPath, '.craft-agent')
  writeFileSync(join(state, 'labels/config.json'), JSON.stringify({ version: 1, labels: [
    { id: 'due', name: 'Due', valueType: 'date' },
    { id: 'person', name: 'Person', valueType: 'string' }, { id: 'a', name: 'Flag' },
  ] }))
  app = await launchApp(fixture)
  const live = app
  await live.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, live.sid)
  await waitFor(live, 'location.search.includes("allSessions%2Fsession")')
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  const id = await evalOn<string>(live, 'new URLSearchParams(location.search).get("route").split("/").pop()')
  const initial = ['person::林', 'person::林', 'a']
  const resetLabels = (labels = initial) => evalOn(live, `window.electronAPI.sessionCommand("${id}", {type:'setLabels', labels:${JSON.stringify(labels)}}, "${ws.id}")`)
  await resetLabels()
  await evalOn(live, `window.labelWrites = []; void window.electronAPI.onSessionEvent(event => {
    if (event.type === 'labels_changed' && event.sessionId === "${id}") window.labelWrites.push(event.labels)
  })`)
  await evalOn(live, `document.querySelector('[data-testid="activity-rail"] nav .lucide-list-filter').closest('button').click()`)
  const row = `[data-panel-role="navigator"] [data-session-id="${id}"]`
  const badge = (name: string, surface: string) => surface === 'list'
    ? `Array.from(document.querySelectorAll('${row} [role="button"]')).find(b=>b.textContent.startsWith('${name}'))`
    : `Array.from(document.querySelectorAll('button[data-slot=popover-trigger]')).find(b=>b.textContent.startsWith('${name}'))`
  const input = `document.querySelector('[role=dialog] input')`
  const remove = `document.querySelector('[role=dialog] button:has(.lucide-trash-2)')`
  const disk = () => JSON.parse(readFileSync(join(state, 'sessions', id, 'session.jsonl'), 'utf8').split('\n')[0]!).labels
  const key = async (key: string, windowsVirtualKeyCode: number, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await live.cdp.send('Input.dispatchKeyEvent', { type, key, text: type === 'keyDown' && key === 'Enter' ? '\r' : '', code: key, windowsVirtualKeyCode, modifiers }, live.sid)
    }
  }
  const pointOf = async (target: string) =>
    evalOn<{ x: number; y: number }>(live, `(() => { const b=${target}; b.scrollIntoView({block:'center'}); const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })()`)
  const mouse = (type: string, point: { x: number; y: number }) =>
    live.cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, live.sid)
  const click = async (target: string) => {
    const point = await pointOf(target)
    await mouse('mousePressed', point)
    await mouse('mouseReleased', point)
  }
  async function openBadge(name: string, surface = 'list') {
    await waitFor(live, badge(name, surface))
    await evalOn(live, `window.labelWrites = []`)
    // Give the navigator keyboard ownership without activating the session.
    if (surface === 'list') await evalOn(live, `document.querySelector('${row} .entity-row-btn').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }))`)
    await evalOn(live, `${badge(name, surface)}.click()`)
    await waitFor(live, `document.activeElement === ${name === 'Flag' ? remove : input}`, 4000)
  }
  async function typeValue(text: string) {
    await evalOn(live, `${input}.select()`)
    await live.cdp.send('Input.insertText', { text }, live.sid)
  }
  async function check(expected: string[], saved = true) {
    await waitFor(live, `!${remove}`, 3000)
    if (saved) await waitFor(live, 'window.labelWrites.length > 0', 3000)
    // Allow queued blur events and the session file flush to finish.
    await Bun.sleep(500)
    assert.deepEqual(await evalOn(live, 'window.labelWrites'), saved ? [expected] : [])
    assert.deepEqual(disk(), expected)
  }

  await openBadge('Person')
  await typeValue('乙')
  await key('Enter', 13)
  await check(['person::乙', 'person::林', 'a'])

  for (const keyboard of [false, true]) {
    await openBadge('Person')
    await typeValue('discard')
    if (keyboard) {
      await key('Tab', 9)
      await waitFor(live, `document.activeElement === ${remove}`)
      await key('Enter', 13)
    } else {
      await click(remove)
    }
    await check(['person::林', 'a'])
    await openBadge('Flag')
    if (keyboard) await key('Enter', 13)
    else await click(remove)
    await check(['person::林'])
    if (!keyboard) await resetLabels()
  }
  const outside = `document.querySelector('[data-tutorial="chat-input"][contenteditable=true]')`
  for (const surface of ['list', 'composer']) {
    for (const name of ['Person', 'Due']) {
      const date = name === 'Due'
      const before = date ? 'due::2026-01-10' : 'person::林'
      const draft = date ? '2026-02-11' : '新'
      const after = date ? `due::${draft}` : `person::${draft}`
      const actions = ['tab', 'outside', 'drag', 'direct', 'escape', 'remove', 'cancel', 'enter', 'keyboardRemove', 'clear']
      if (date) actions.push('calendar', 'invalid')
      for (const action of actions) {
        console.log(surface, name, action)
        await evalOn(live, 'window.labelWrites = []')
        await resetLabels([before, 'a'])
        await waitFor(live, 'window.labelWrites.length > 0')
        await openBadge(name, surface)
        await typeValue(action === 'invalid' ? 'invalid' : draft)
        if (['tab', 'outside', 'escape', 'keyboardRemove'].includes(action)) {
          // Shift+Tab reaches Remove without going through the date picker trigger.
          await key('Tab', 9, date ? 8 : 0)
          await waitFor(live, `document.activeElement === ${remove}`)
        }
        switch (action) {
          case 'clear':
            await evalOn(live, `${input}.select()`)
            await key('Backspace', 8)
            await click(outside)
            break
          case 'invalid':
            await key('Enter', 13)
            await waitFor(live, `${input}?.closest('[role=dialog]')?.dataset.state === 'open'`)
            await click(outside)
            break
          case 'tab': await key('Tab', 9); break
          case 'direct':
          case 'outside': await click(outside); break
          case 'drag': {
            const start = await pointOf(remove)
            const end = { x: start.x, y: start.y - 90 }
            await mouse('mousePressed', start)
            await waitFor(live, `document.activeElement === ${remove}`)
            await mouse('mouseMoved', end)
            await mouse('mouseReleased', end)
            break
          }
          case 'calendar':
            await key('ArrowDown', 40)
            // The grid mounts before the nested popover takes keyboard focus.
            await waitFor(live, `document.activeElement.closest('[role=dialog]')?.querySelector('[role=grid]')`)
            await key('Escape', 27)
            await waitFor(live, `!document.querySelector('[role=grid]') &&
              document.activeElement === document.querySelector('[role=dialog][data-state=open] button:has(.lucide-calendar-days)')`)
            await key('Escape', 27)
            break
          case 'cancel':
          case 'escape': await key('Escape', 27); break
          case 'remove': await click(remove); break
          case 'keyboardRemove':
          case 'enter': await key('Enter', 13); break
        }
        if (['escape', 'cancel', 'calendar', 'invalid'].includes(action)) await check([before, 'a'], false)
        else if (['remove', 'keyboardRemove'].includes(action)) await check(['a'])
        else if (action === 'clear') await check([date ? 'due' : 'person', 'a'])
        else await check([after, 'a'])
      }
    }
  }
  console.log('PASS: session label edits, cancellation and removal on both badge surfaces')
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
