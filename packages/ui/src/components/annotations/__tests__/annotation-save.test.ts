// input: Real ResponseCard and its fullscreen reader in a hidden Electron window, with a host that can fail or stall
// output: Draft retention, retry, duplicate-submit, late-success and unhandled-rejection checks for both surfaces
// pos: Guards the shared annotation save contract between the chat card and the fullscreen reader

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

const repoRoot = join(import.meta.dir, '../../../../../..')

const entrySource = `
  import React from 'react'
  import { flushSync } from 'react-dom'
  import { createRoot } from 'react-dom/client'
  import i18n from 'i18next'
  import { I18nextProvider, initReactI18next } from 'react-i18next'
  import en from './packages/shared/src/i18n/locales/en.json'
  import { PlatformProvider } from './packages/ui/src/context/PlatformContext'
  import { TooltipProvider } from './packages/ui/src/components/tooltip'
  import { annotationSaveFailureDescription } from './packages/ui/src/components/annotations/annotation-save-errors'
  import { ResponseCard } from './packages/ui/src/components/chat/TurnCard'

  const host = { next: 'ok', calls: [], held: [], sent: [], unhandled: [] }
  window.__host = host
  window.addEventListener('unhandledrejection', event => host.unhandled.push(String(event.reason)))

  function App({ initial }) {
    const [annotations, setAnnotations] = React.useState(initial)
    const [saveError, setSaveError] = React.useState('')
    // Mirrors ChatDisplay: async callbacks that reject after reporting the failure.
    const save = (kind, apply) => {
      host.calls.push(kind)
      if (host.next === 'throw') throw new Error('SAVE_THREW')
      if (host.next === 'fail') {
        const error = new Error('ANNOTATION_TOO_LARGE')
        setSaveError(annotationSaveFailureDescription(error, key => testI18n.t(key)))
        return Promise.reject(error)
      }
      setSaveError('')
      if (host.next === 'hold') return new Promise(resolve => host.held.push(() => { apply(); resolve() }))
      apply()
      return Promise.resolve()
    }
    return (
      <>
      {saveError && <div role="alert">{saveError}</div>}
      <ResponseCard
        text={'Alpha paragraph for annotations.\\n\\nBravo paragraph for annotations.\\n\\n\`\`\`ts\\nconst block = 1\\n\`\`\`'}
        isStreaming={false}
        sessionId="session"
        messageId="message"
        annotations={annotations}
        onAddAnnotation={(_id, annotation) => save('add', () => setAnnotations(prev => [...prev, annotation]))}
        onUpdateAnnotation={(_id, annotationId, patch) => save('update', () => setAnnotations(prev =>
          prev.map(item => item.id === annotationId ? { ...item, ...patch } : item)))}
        onRemoveAnnotation={() => {}}
        onSaveAndSendFollowUp={target => host.sent.push(target)}
      />
      </>
    )
  }

  const testI18n = i18n.createInstance().use(initReactI18next)
  testI18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en } } }).then(() => {
    const root = createRoot(document.getElementById('root'))
    let generation = 0
    window.__mount = initial => {
      Object.assign(host, { next: 'ok', calls: [], held: [], sent: [], unhandled: [] })
      flushSync(() => root.render(
        <I18nextProvider i18n={testI18n}>
          <PlatformProvider actions={{}}>
            <TooltipProvider><App key={++generation} initial={initial} /></TooltipProvider>
          </PlatformProvider>
        </I18nextProvider>
      ))
    }
  })
`

/** Runs in the page. Every scenario drives the DOM the way a reader would. */
const scenarios = `async () => {
  const host = window.__host;
  const pause = (ms = 60) => new Promise(r => setTimeout(r, ms));
  // A dismissed island stays in the DOM through its close grace (220ms) and exit animation (440ms).
  const afterIslandExit = () => pause(900);
  const wait = async (label, fn, ms = 8000) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      const value = fn();
      if (value) return value;
      await pause(15);
    }
    throw new Error('Timed out waiting for ' + label);
  };
  await wait('mount', () => window.__mount);

  const existing = [{
    id: 'existing', schemaVersion: 1, createdAt: 1, intent: 'comment',
    body: [{ type: 'highlight' }, { type: 'note', text: 'Old note', format: 'plain' }],
    target: { source: { sessionId: 'session', messageId: 'message' }, selectors: [
      { type: 'text-position', start: 0, end: 5 },
      { type: 'text-quote', exact: 'Alpha', prefix: '', suffix: '' },
    ] },
    style: { color: 'yellow' },
    meta: { followUp: { text: 'Old note', createdAt: 1 } },
  }];

  const surfaceApi = surface => {
    // The island is itself a dialog, so only the reader's own dialog marks the fullscreen surface.
    const inSurface = el => !!el.closest('[role="dialog"]:not([data-ca-island-dialog])') === (surface === 'fullscreen');
    const all = selector => [...document.querySelectorAll(selector)].filter(inSurface);
    const editor = () => all('[data-ca-annotation-island] textarea:not([aria-hidden])')[0];
    const button = label => all('[data-ca-annotation-island] button').find(el => el.textContent.trim() === label);
    const paragraph = word => all('p').find(el => el.textContent.startsWith(word));
    const mouse = (type, el, init = {}) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init }));
    return {
      all, editor, button, paragraph, mouse,
      async open(initial = []) {
        window.__mount(initial);
        if (surface === 'fullscreen') {
          (await wait('fullscreen button', () => document.querySelector('button[title="View Fullscreen"]'))).click();
        }
        await wait('content', () => paragraph('Alpha'));
        await pause();
      },
      async startNote(word, text) {
        const el = paragraph(word);
        const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, word.length);
        // Pressing outside dismisses the previous island; its buttons stay clickable until it is gone.
        mouse('mousedown', el);
        await wait('previous island to leave', () => !all('[data-ca-annotation-island]').length);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
        const rect = range.getBoundingClientRect();
        mouse('mouseup', el, { clientX: rect.left + 4, clientY: rect.top + 4 });
        (await wait('follow-up action', () => button('Follow-up'))).click();
        await this.editable();
        this.type(text);
        await wait('draft', () => editor()?.value === text);
      },
      editable: () => wait('editable note', () => editor() && !editor().readOnly),
      type(text) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor(), text);
        editor().dispatchEvent(new Event('input', { bubbles: true }));
      },
      async save() { button('Save').click(); await pause(); },
      draft: () => editor()?.value ?? null,
      closed: () => wait('editor to close', () => !editor()),
      notes: () => all('[data-ca-annotation-index]').length,
    };
  };

  const failThenRetry = async ui => {
    host.next = 'fail';
    await ui.save();
    await afterIslandExit();
    const draftAfterFailure = ui.draft();
    const promptAfterFailure = await wait('save failure prompt', () => document.querySelector('[role="alert"]')?.textContent || null);
    host.next = 'ok';
    if (draftAfterFailure !== null) {
      await ui.save();
      await ui.closed();
    }
    return { draftAfterFailure, promptAfterFailure, calls: [...host.calls], unhandled: [...host.unhandled], notes: ui.notes() };
  };

  const run = async surface => {
    const ui = surfaceApi(surface);
    const result = {};

    await ui.open();
    await ui.startNote('Alpha', 'My note');
    result.add = await failThenRetry(ui);

    await ui.open(existing);
    const chip = await wait('chip', () => ui.all('[data-ca-annotation-index]')[0]);
    chip.click();
    (await wait('edit button', () => ui.button('Edit'))).click();
    await ui.editable();
    ui.type('New note');
    await wait('edited draft', () => ui.draft() === 'New note');
    result.update = await failThenRetry(ui);

    await ui.open();
    await ui.startNote('Alpha', 'Once');
    host.next = 'hold';
    await ui.save();
    const locked = await wait('lock', () => ui.editor()?.readOnly, 1000).catch(() => false);
    const pending = { draft: ui.draft(), readOnly: locked };
    if (ui.button('Save')) await ui.save();
    const callsWhilePending = host.calls.length;
    host.held.forEach(settle => settle());
    await ui.closed();
    result.pending = { ...pending, callsWhilePending };

    await ui.open();
    await ui.startNote('Alpha', 'First');
    host.next = 'hold';
    await ui.save();
    ui.button('Cancel')?.click();
    await ui.closed();
    await ui.startNote('Bravo', 'Second');
    host.held.forEach(settle => settle());
    await afterIslandExit();
    result.lateSuccess = { draft: ui.draft(), readOnly: ui.editor()?.readOnly };

    result.highlight = {};
    for (const mode of ['fail', 'throw']) {
      await ui.open();
      host.next = mode;
      let uncaught = 0;
      const onError = event => { uncaught++; event.preventDefault(); };
      window.addEventListener('error', onError);
      ui.mouse('mouseup', ui.all('[data-ca-block-path]')[0], { shiftKey: true });
      await pause();
      window.removeEventListener('error', onError);
      result.highlight[mode] = { calls: [...host.calls], failures: host.unhandled.length + uncaught };
    }
    return result;
  };

  const saveAndSend = async () => {
    const ui = surfaceApi('card');
    const send = async () => {
      const trigger = await wait('submit menu', () => ui.all('button[aria-label="More submit actions"]')[0]);
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      (await wait('send item', () => [...document.querySelectorAll('[role="menuitem"]')]
        .find(el => el.textContent.includes('Save & Send')))).click();
      await afterIslandExit();
    };
    await ui.open();
    await ui.startNote('Alpha', 'Send me');
    host.next = 'fail';
    await send();
    const sentAfterFailure = host.sent.length;
    const draftAfterFailure = ui.draft();
    host.next = 'ok';
    await send();
    await ui.closed();
    return { sentAfterFailure, draftAfterFailure, sent: host.sent.map(({ annotationId, ...rest }) => rest) };
  };

  return { card: await run('card'), fullscreen: await run('fullscreen'), saveAndSend: await saveAndSend() };
}`

let dir: string
let result: any

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'annotation-save-'))

  // Build in a one-shot subprocess to avoid esbuild's shared service pipes under Bun.
  const buildRunner = `
    import { build } from 'esbuild';
    const r = await build({
      stdin: { contents: ${JSON.stringify(entrySource)}, resolveDir: ${JSON.stringify(repoRoot)}, loader: 'tsx', sourcefile: 'annotation-save-entry.tsx' },
      bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false,
      tsconfig: ${JSON.stringify(join(repoRoot, 'packages/ui/tsconfig.json'))},
      plugins: [{
        name: 'stub-assets',
        setup(b) {
          b.onResolve({ filter: /\\?url$|\\.css$/ }, args => ({ path: args.path, namespace: 'stub-asset' }));
          b.onLoad({ filter: /.*/, namespace: 'stub-asset' }, () => ({ contents: 'export default ""', loader: 'js' }));
        },
      }],
    });
    process.stdout.write(r.outputFiles[0].text);
  `
  const bundle = Bun.spawnSync([process.execPath, '-e', buildRunner], { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe', timeout: 20_000 })
  expect(bundle.exitCode, bundle.stderr.toString()).toBe(0)

  const script = join(dir, 'run.cjs')
  await writeFile(script, `
    const { app, BrowserWindow } = require('electron');
    app.dock?.hide();
    app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ width: 960, height: 720, show: false, webPreferences: { sandbox: true, backgroundThrottling: false } });
      await win.loadURL('data:text/html,<div id="root" style="padding-top:200px"></div>');
      await win.webContents.executeJavaScript(${JSON.stringify(bundle.stdout.toString())});
      console.log('RESULT:' + JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(`(${scenarios})()`)})));
      app.quit();
    }).catch(err => { console.error(err); app.exit(1); });
  `)

  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // Other suites mock electron globally; resolve its binary in a fresh Bun process.
  const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
  expect(binary.exitCode, binary.stderr.toString()).toBe(0)
  const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], { env, stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => child.kill(), 60_000)
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  expect(exit, stderr).toBe(0)
  result = JSON.parse(stdout.split('RESULT:')[1]!.trim())
}, 90_000)

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe.each(['card', 'fullscreen'] as const)('annotation save from the %s surface', surface => {
  it('keeps a new note after a failed save and saves it on retry', () => {
    expect(result[surface].add).toEqual({ draftAfterFailure: 'My note', promptAfterFailure: 'This annotation is too long to save. Shorten it and try again.', calls: ['add', 'add'], unhandled: [], notes: 1 })
  })

  it('keeps an edited note after a failed save and saves it on retry', () => {
    expect(result[surface].update).toEqual({ draftAfterFailure: 'New note', promptAfterFailure: 'This annotation is too long to save. Shorten it and try again.', calls: ['update', 'update'], unhandled: [], notes: 1 })
  })

  it('locks the note while saving and submits it once', () => {
    expect(result[surface].pending).toEqual({ draft: 'Once', readOnly: true, callsWhilePending: 1 })
  })

  it('does not clear a newer note when an earlier save finishes late', () => {
    expect(result[surface].lateSuccess).toEqual({ draft: 'Second', readOnly: false })
  })

  it('contains a failed Shift+click highlight', () => {
    expect(result[surface].highlight).toEqual({
      fail: { calls: ['add'], failures: 0 },
      throw: { calls: ['add'], failures: 0 },
    })
  })
})

it('sends a follow-up only after its note was saved', () => {
  expect(result.saveAndSend).toEqual({
    sentAfterFailure: 0,
    draftAfterFailure: 'Send me',
    sent: [{ messageId: 'message', note: 'Send me', selectedText: 'Alpha' }],
  })
})
