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
    { id: 'person', name: 'Person', valueType: 'string' }, { id: 'a', name: 'Flag' },
  ] }))
  app = await launchApp(fixture)
  const live = app
  await live.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, live.sid)
  await waitFor(live, 'location.search.includes("allSessions%2Fsession")')
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  const id = await evalOn<string>(live, 'new URLSearchParams(location.search).get("route").split("/").pop()')
  const initial = ['person::林', 'person::林', 'a']
  const resetLabels = () => evalOn(live, `window.electronAPI.sessionCommand("${id}", {type:'setLabels', labels:${JSON.stringify(initial)}}, "${ws.id}")`)
  await resetLabels()
  await evalOn(live, `window.labelWrites = []; void window.electronAPI.onSessionEvent(event => {
    if (event.type === 'labels_changed' && event.sessionId === "${id}") window.labelWrites.push(event.labels)
  })`)
  await evalOn(live, `document.querySelector('[data-testid="activity-rail"] nav .lucide-list-filter').closest('button').click()`)
  const row = `[data-panel-role="navigator"] [data-session-id="${id}"]`
  const badge = (name: string) => `Array.from(document.querySelectorAll('${row} [role="button"]')).find(b=>b.textContent.startsWith('${name}'))`
  const input = `document.querySelector('[role=dialog] input')`
  const remove = `document.querySelector('[role=dialog] button:has(.lucide-trash-2)')`
  const disk = () => JSON.parse(readFileSync(join(state, 'sessions', id, 'session.jsonl'), 'utf8').split('\n')[0]!).labels
  const key = async (key: string, windowsVirtualKeyCode: number) => {
    for (const type of ['keyDown', 'keyUp']) {
      await live.cdp.send('Input.dispatchKeyEvent', { type, key, text: type === 'keyDown' && key === 'Enter' ? '\r' : '', code: key, windowsVirtualKeyCode }, live.sid)
    }
  }
  const click = async (target: string) => {
    const point = await evalOn<{ x: number; y: number }>(live, `(() => { const b=${target}; b.scrollIntoView({block:'center'}); const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })()`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await live.cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, live.sid)
    }
  }
  async function openBadge(name: string) {
    await waitFor(live, badge(name))
    await evalOn(live, `window.labelWrites = []`)
    // Give the navigator keyboard ownership without activating the session.
    await evalOn(live, `document.querySelector('${row} .entity-row-btn').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }))`)
    await evalOn(live, `${badge(name)}.click()`)
    await waitFor(live, `document.activeElement === ${name === 'Flag' ? remove : input}`, 4000)
  }
  async function typeValue(text: string) {
    await evalOn(live, `${input}.select()`)
    await live.cdp.send('Input.insertText', { text }, live.sid)
  }
  async function check(expected: string[]) {
    await waitFor(live, `!${remove}`, 3000)
    await waitFor(live, 'window.labelWrites.length > 0', 3000)
    // Allow queued blur events and the session file flush to finish.
    await Bun.sleep(500)
    assert.deepEqual(await evalOn(live, 'window.labelWrites'), [expected])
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
  console.log('PASS: duplicate list badge commits once and Remove discards edits by mouse and keyboard')
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
