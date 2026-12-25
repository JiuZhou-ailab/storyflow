// input: The real App bundled for a hidden Electron window, with a scripted Host
// output: Drafts that survive, clear or return once per send, plan approval and edit
// pos: Guards the draft lifecycle across Host timing and conversation switches (#548)
import { beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []
const WINDOWS_AT_ONCE = 3
const electronDir = resolve(import.meta.dir, '../../..')
const shims = resolve(electronDir, '../webui/src/shims')

const buildScript = (outfile: string) => `
import { build } from 'esbuild'
import { builtinModules } from 'node:module'
const assets = ['png', 'svg', 'gif', 'jpg', 'webp', 'css', 'ttf', 'woff', 'woff2', 'pdf', 'mp3', 'wav']
await build({
  entryPoints: [${JSON.stringify(join(import.meta.dir, 'draft-delivery.harness.tsx'))}],
  outfile: ${JSON.stringify(outfile)},
  tsconfig: ${JSON.stringify(join(electronDir, 'tsconfig.json'))},
  bundle: true, platform: 'browser', format: 'iife', logLevel: 'error',
  loader: Object.fromEntries(assets.map(extension => ['.' + extension, 'empty'])),
  // Vite expands import.meta.glob; the bundled themes it finds are irrelevant here.
  define: { 'import.meta.glob': 'noBundledFiles' },
  banner: { js: 'const noBundledFiles = () => ({});' },
  plugins: [{
    name: 'browser-shims',
    setup(build) {
      build.onResolve({ filter: /\\?url$/ }, () => ({ path: 'url', namespace: 'stub' }))
      build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default ""' }))
      build.onResolve({ filter: /^(node:)?[a-z_]+(\\/promises)?$/ }, ({ path }) => {
        const name = path.replace('node:', '')
        if (!builtinModules.includes(name)) return
        return { path: ${JSON.stringify(shims)} + (name === 'fs/promises' ? '/fs-promises.ts' : '/node-builtins.ts') }
      })
    },
  }],
})
`

const mainScript = (dir: string) => `
const { app, BrowserWindow } = require('electron')
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))})
app.on('window-all-closed', () => {})
app.whenReady().then(async () => {
  const inFreshWindow = async (name, code) => {
    const started = Date.now()
    const win = new BrowserWindow({ show: false, width: 1300, height: 840,
      webPreferences: { sandbox: true, backgroundThrottling: false, partition: name } })
    try {
      await win.loadFile(${JSON.stringify(join(dir, 'index.html'))}, {
        query: { workspaceId: 'demo-project', ws: 'demo-project', route: 'allSessions/session/chat' },
      })
      const ime = name === 'send: composition survives confirmation' || name === 'send: select all and compose'
      const cdp = win.webContents.debugger
      if (ime || name.startsWith('send: caret after ')) {
        // A hidden window needs focus emulation for native blur and composition events.
        cdp.attach('1.3')
        await cdp.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      }
      if (ime) {
        await cdp.sendCommand('Runtime.addBinding', { name: 'ime' })
        cdp.on('message', (_, method, params) => {
          if (method !== 'Runtime.bindingCalled' || params.name !== 'ime') return
          if (params.payload === 'start') {
            void cdp.sendCommand('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
          } else {
            void cdp.sendCommand('Input.insertText', { text: params.payload === 'replace' ? '好的，我知道了' : '你好' })
          }
        })
      }
      return await win.webContents.executeJavaScript(code)
    } finally {
      console.error('[draft-delivery]', name, Date.now() - started, 'ms')
      if (!win.isDestroyed()) win.destroy()
    }
  }
  const names = await inFreshWindow('names', 'scenarioNames')
  const results = {}
  await Promise.all(Array.from({ length: ${WINDOWS_AT_ONCE} }, async () => {
    for (let name; (name = names.shift()); ) {
      results[name] = await inFreshWindow(name,
        'runScenario(' + JSON.stringify(name) + ').catch(error => ({ error: error.stack }))')
    }
  }))
  console.log('RESULT:' + JSON.stringify(results))
  app.quit()
}).catch(error => { console.error(error); app.exit(1) })
`

let results: Record<string, unknown> = {}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'draft-delivery-ui-'))
  try {
    // A one-shot build avoids esbuild's shared Node subprocess pipes under Bun.
    const bundle = Bun.spawnSync([process.execPath, '-e', buildScript(join(dir, 'bundle.js'))], {
      cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
    })
    expect(bundle.exitCode, `esbuild ${bundle.signalCode ?? ''}\n${bundle.stderr.toString()}`).toBe(0)
    await writeFile(join(dir, 'index.html'),
      '<!DOCTYPE html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>')
    await writeFile(join(dir, 'main.cjs'), mainScript(dir))

    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Other suites mock electron globally; resolve its binary in a fresh Bun process.
    const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
    expect(binary.exitCode, binary.stderr.toString()).toBe(0)
    const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, join(dir, 'main.cjs')], {
      env, stdout: 'pipe', stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 120_000)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    if (process.env.DRAFT_DELIVERY_TIMINGS) console.error(stderr)
    expect(exit, stderr).toBe(0)
    results = JSON.parse(stdout.split('RESULT:')[1]!)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 160_000)

const empty = { text: '', files: [] }
const oldMessage = { text: 'old question', files: ['old.txt'] }

test('separate attachments finishing together keep pending text and every file on screen and in the immediate save', () => {
  const draft = { text: 'hello', files: ['first.txt', 'second.txt', 'third.txt'] }
  expect(results['draft: consecutive attachments while typing']).toEqual({ composer: draft, saved: draft })
})

test('a draft still being typed survives a project switch', () => {
  const draft = { text: 'hello', files: [] }
  expect(results['draft: switch project and back']).toEqual({ other: empty, kept: draft, composer: draft })
})

test('editing a message brings back its attachments when the event beats the result', () => {
  expect(results['edit: event before result']).toEqual({ composer: oldMessage, saved: oldMessage })
})

test('the draft in progress is asked about untouched, and undo returns to it', () => {
  const draft = { text: 'my draft', files: ['mine.txt'] }
  expect(results['edit: replace, then undo'])
    .toEqual({ asked: draft, replaced: oldMessage, undone: draft, saved: draft })
})

test('keeping the draft leaves it as it was', () => {
  const draft = { text: 'my draft', files: [] }
  expect(results['edit: keep the draft']).toEqual({ composer: draft, saved: draft })
})

test('an edit finished off screen restores into its own conversation', () => {
  expect(results['edit: switch away and back']).toEqual({ other: empty, composer: oldMessage, saved: oldMessage })
})

test('a message confirmed while its conversation is off screen leaves the draft', () => {
  expect(results['send: switch away, then confirmed'])
    .toEqual({ sent: [['hello', ['mine.txt']]], composer: empty, saved: empty })
})

test('coming back before the confirmation cannot send the message twice', () => {
  expect(results['send: come back before it is confirmed']).toEqual({
    waiting: { sent: 1, composer: { text: 'hello', files: [] } }, sent: 1, composer: empty, saved: empty,
  })
})

test('a draft edited after coming back survives the confirmation', () => {
  const draft = { text: ', and more', files: [] }
  expect(results['send: draft edited after coming back']).toEqual({ composer: draft, saved: draft })
})

const pendingEdits = { text: 'hellowo', files: ['sent.txt', 'new.txt'] }

test('a fast append and backspace after Enter leave only the addition and keep the caret at the end', () => {
  const addition = { text: 'wo', files: ['new.txt'] }
  expect(results['send: rapid append after enter']).toEqual({
    before: pendingEdits, after: addition, saved: addition, caret: true,
    sent: [{ text: 'hello', files: ['sent.txt'] }, addition],
  })
})

const continuousText = 'abcdefghijklmnopqrstuvwxyz0123456789!'
test.each([
  ['key at confirmation', 'abcZ'],
  ['confirm early while typing', continuousText],
  ['confirm midway while typing', continuousText],
  ['confirm late while typing', continuousText],
])('%s preserves every character on screen, on disk and in the next send', (scenario, text) => {
  const draft = { text, files: [] }
  expect(results['send: ' + scenario]).toEqual({ composer: draft, saved: draft, next: text })
})

test.each(['permission', 'mention'])('confirmation after using the %s menu keeps the caret at the end of the addition', menu => {
  const draft = { text: 'second message!', files: [] }
  expect(results['send: caret after ' + menu + ' menu']).toEqual({ composer: draft, saved: draft })
})

test('confirmation during IME composition keeps the composed text', () => {
  const draft = { text: '你好', files: [] }
  expect(results['send: composition survives confirmation']).toEqual({
    active: true, composer: draft, saved: draft, sent: ['hello'],
  })
})

test.each(['rejected', 'unknown'])('send outcome %s preserves edits made while it was pending', outcome => {
  expect(results['send: ' + outcome + ' while typing']).toEqual({
    before: pendingEdits, composer: pendingEdits, saved: pendingEdits,
  })
})

test.each([
  ['paste', 'hello world'],
  ['compose', '好的，我知道了'],
])('select all and %s keeps a replacement starting with the sent text', (action, text) => {
  const draft = { text, files: [] }
  expect(results['send: select all and ' + action]).toEqual({ composer: draft, saved: draft })
})

test('the next character lands at the live caret within the addition after confirmation', () => {
  const draft = { text: 'world', files: [] }
  expect(results['send: caret in the addition']).toEqual({ composer: draft, saved: draft })
})

test.each(['plan', 'composer'])('overlapping sends clear the draft with %s confirmed first', first => {
  expect(results['plan: overlapping sends, ' + first + ' first']).toEqual({
    after: empty, saved: empty, sent: 2, message: 'shorter please and faster',
  })
})

test('clearing and retyping inside the debounce keeps the entire replacement', () => {
  const draft = { text: 'hello world', files: [] }
  expect(results['send: clear and retype before debounce']).toEqual({ composer: draft, saved: draft })
})

test('a send refused before it reaches the Host keeps the draft', () => {
  const draft = { text: 'hello', files: [] }
  expect(results['send: rejected before it leaves']).toEqual({ sent: 0, composer: draft, saved: draft })
})

test('a lost receipt keeps the draft until the same message is confirmed', () => {
  expect(results['send: receipt lost, confirmed late'])
    .toEqual({ failed: { text: 'hello', files: ['mine.txt'] }, composer: empty, saved: empty, sent: 1 })
})

test('a durable reconnect snapshot alone prevents resending the message on Enter', () => {
  expect(results['reconnect: stored']).toEqual({ composer: empty, saved: empty, sent: 1 })
})

test.each(['edited', 'missing', 'unconfirmed'])('reconnect keeps the draft when %s', outcome => {
  const draft = { text: outcome === 'edited' ? 'new draft' : 'hello', files: ['mine.txt'] }
  expect(results['reconnect: ' + outcome]).toEqual({ composer: draft, saved: draft, sent: 1 })
})

test('a late confirmation spares a draft edited since', () => {
  const draft = { text: 'something else', files: [] }
  expect(results['send: receipt lost, draft edited']).toEqual({ composer: draft, saved: draft })
})

test('a title update during the failure check does not leave the conversation busy', () => {
  expect(results['send: title arrives while a failure is checked']).toEqual({ stop: false, composer: empty })
})

test('a plan note is sent once while its approval waits', () => {
  expect(results['plan: note sent once']).toEqual({
    waiting: { sent: 1, composer: { text: 'shorter please', files: [] } },
    notes: [true], composer: empty, saved: empty,
  })
})

test('a plan note is sent once, after compaction', () => {
  expect(results['plan: note sent once after compaction']).toEqual({
    waiting: { sent: ['/compact'], composer: { text: 'shorter please', files: [] } },
    notes: [false, true], composer: empty, saved: empty,
  })
})

test('a plan compacted off screen is sent once on return', () => {
  expect(results['plan: compaction ends off screen'])
    .toEqual({ notes: [false, true], composer: empty, saved: empty })
})

test('a plan approval that fails keeps its note', () => {
  const draft = { text: 'shorter please', files: [] }
  expect(results['plan: failed approval keeps the note']).toEqual({ composer: draft, saved: draft })
})

test('a popover composer empties after every message', () => {
  expect(results['popover: every message leaves the box']).toEqual({ sent: 3, left: ['', '', ''] })
})

test('switching projects before reconnect still settles the original draft on return', () => {
  expect(results['reconnect: away']).toEqual({ composer: empty, saved: empty, sent: 1 })
})

test('successive plans execute once each without remounting the composer', () => {
  expect(results['plan: consecutive']).toEqual(['/compact', 'first', '/compact', 'second'])
})

test('a refused execution retains the plan and note for a successful retry', () => {
  expect(results['plan: rejected execution']).toEqual({
    failed: { dispatched: false, note: 'shorter please', text: 'shorter please' }, attempts: 2, text: '',
  })
})

test('an unknown execution keeps its claim and never retries on remount', () => {
  expect(results['plan: unknown execution']).toEqual({
    failed: { dispatched: true, note: 'shorter please', text: 'shorter please' }, attempts: 1, text: 'shorter please',
  })
})

test('a refused first message keeps the session, error and draft for retry', () => {
  const draft = { text: 'hello', files: ['mine.txt'] }
  expect(results['new session: refused first message']).toEqual({
    cleanup: false, reason: true, failed: draft, draft, attempts: [draft, draft], after: empty,
  })
})

test('a refused popover restores only user input and retries with its hidden context', () => {
  const draft = { text: 'hello', files: ['mine.txt'] }
  const attempt = { samePrompt: true, sameBadges: true, files: draft.files }
  expect(results['new session: refused popover']).toEqual({
    cleanup: false, reason: true, failed: draft, draft, attempts: [attempt, attempt], after: empty,
    leaked: false, badge: true,
  })
})

test('leaving an empty session with only whitespace requests cleanup', () => {
  expect(results['new session: whitespace']).toBe('  \n ')
})

test('an expired permission leaves the next request actionable even on double click', () => {
  expect(results['cards: permission']).toEqual({ calls: ['first', 'second'], busy: true, expired: 1, restored: true })
})

test('Enter and repeated form submissions deliver one credential and reset the next card', () => {
  expect(results['cards: credential']).toEqual({ calls: ['first'], busy: true, labels: 1, next: '' })
})

test('focus preserves choices, click switches modes, and a rejected answer can be resubmitted', () => {
  expect(results['cards: question']).toEqual({ kept: true, cleared: true, busy: true, failure: true, calls: ['A', 'A'] })
})

test('sends a manuscript with a follow-up example verbatim', () => {
  expect(results['cards: manuscript']).toBe('**Follow-ups** preface [#3] illustration → note and ending')
})

test('history exposes attachment buttons and announces clipboard failures', () => {
  expect(results['cards: history']).toEqual({ attachment: true, failure: true })
})

test('stop reports failure and retries once', () => {
  expect(results['cards: stop']).toEqual({ calls: 2, busy: true, failure: true, recovered: true })
})

test('a failed switch shows the current model and retries the requested model', () => {
  expect(results['cards: model']).toEqual({ calls: ['alternative', 'alternative'], busy: true, previous: true, changed: true })
})

test('30 prompts share one tab stop and selection focuses the message', () => {
  expect(results['cards: toc']).toEqual({ count: 30, stops: 1, skipped: true, stable: true, closed: true, target: 'Question 1' })
})

test('admin approval locks while pending and resets the next request', () => {
  expect(results['cards: admin']).toEqual({ calls: ['old', 'live'], busy: true, reset: true })
})

test('auth retries after disconnect and ignores a late timeout after completion', () => {
  expect(results['cards: auth']).toEqual({ calls: 2, retry: true, unknown: true, lateNotice: false })
})

test('first opening a long diff puts the selected file in the viewport', () => {
  expect(results['cards: diff']).toBe(true)
})
