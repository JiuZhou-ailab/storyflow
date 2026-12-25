// input: Built Electron app, isolated project files, and deterministic Market responses
// output: Catalog refresh/recovery, authenticated publication, real file installation, and Skill draft and mode checks
// pos: Skills Market UI acceptance; publication is intercepted and never reaches the public registry
import { rendererLanguage } from './renderer-language'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, waitFor, type LaunchedApp } from '../perf/launch'
import { buildSkillInstallDeepLink, prepareMarketSkillBundle, sha256Hex } from '../../packages/shared/src/skills/marketplace'

const temporaryRoot = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'tmp'], { encoding: 'utf8' }).trim()
mkdirSync(temporaryRoot, { recursive: true })
const fixture = mkdtempSync(join(temporaryRoot, 'storyflow-skills-market-'))
let app: LaunchedApp | undefined
try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: resolve(import.meta.dirname, '../..'), stdio: 'pipe' })
  const config = JSON.parse(readFileSync(join(fixture, 'config.json'), 'utf8'))
  const workspace = config.workspaces[0]
  const localPath = join(workspace.rootPath, '.pi/skills/qa-upload')
  mkdirSync(localPath, { recursive: true })
  writeFileSync(join(localPath, 'SKILL.md'), '---\nname: qa-upload\ndescription: Local upload acceptance\n---\n\nHelp the user write a short story.\n')
  writeFileSync(join(localPath, 'reference.md'), 'A supporting reference.\n')
  const markdown = '---\nname: qa-consume\ndescription: Consumption acceptance\n---\n\nAsk the user for their story idea.\n'
  const bundle = prepareMarketSkillBundle({
    bundle: { version: 1, exportedAt: 1, resources: { skills: [{ slug: 'qa-consume', files: [{ relativePath: 'SKILL.md', contentBase64: Buffer.from(markdown).toString('base64'), size: Buffer.byteLength(markdown) }] }] } },
    publication: { version: '1.0.0', displayName: 'QA Consumption', summary: 'Consumption acceptance', license: 'MIT', visibility: 'company' },
  }, { name: 'QA' })
  const raw = JSON.stringify(bundle)
  const sha256 = await sha256Hex(raw)
  const summary = { slug: 'qa-consume', version: '1.0.0', displayName: 'QA Consumption', summary: 'Consumption acceptance', license: 'MIT', visibility: 'company', author: 'QA', publisher: { id: 'qa-user', displayName: 'QA' }, tags: [], roots: [], downloadCount: 0, sha256 }
  const detail = { ...summary, skillMarkdown: markdown, manifest: JSON.parse(Buffer.from(bundle.resources.skills![0]!.files.find(file => file.relativePath === 'storyflow.json')!.contentBase64, 'base64').toString()), downloadPath: '/unused', installUrl: buildSkillInstallDeepLink(summary as never) }
  app = await launchApp(fixture)
  const live = app
  const language = process.env.E2E_LANGUAGE
  if (language) {
    await waitFor(live, 'document.querySelector("[data-tutorial=activity-profile]")')
    await evalOn(live, `localStorage.setItem('i18nextLng', ${JSON.stringify(language)}); location.reload()`)
    await waitFor(live, `document.documentElement.lang === ${JSON.stringify(language)}`)
  }
  const { t, literal } = await rendererLanguage(live)
  await waitFor(live, 'window.electronAPI && document.querySelector("[data-tutorial=activity-profile]")')
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)

  await evalOn(live, `window.electronAPI.switchWorkspace(${JSON.stringify(workspace.id)})`)
  await evalOn(live, `(() => { const url = new URL(location.href); url.search = new URLSearchParams({workspaceId:${JSON.stringify(workspace.id)},ws:${JSON.stringify(workspace.id)},route:'allSessions'}).toString(); location.href=url.href })()`)
  await waitFor(live, 'document.querySelector("[data-tutorial=activity-profile]")')
  await live.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, live.sid)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  assert.ok((await evalOn<Array<{slug: string}>>(live, `window.electronAPI.getSkills(${JSON.stringify(workspace.id)})`)).some(skill => skill.slug === 'qa-upload'))

  // Patch only the isolated fixture's Market IPC at a preload breakpoint. Real resource RPCs remain intact.
  console.log('QA: shell ready; intercepting Market IPC')
  let preloadContextId: number | undefined
  const recordPreloadContext = (event: { url: string; executionContextId: number }) => {
    if (event.url.endsWith('/bootstrap-preload.cjs')) preloadContextId = event.executionContextId
  }
  live.cdp.on('Debugger.scriptParsed', recordPreloadContext)
  await live.cdp.send('Debugger.enable', {}, live.sid)
  const preloadLines = readFileSync(resolve('apps/electron/dist/bootstrap-preload.cjs'), 'utf8').split('\n')
  const listBinding = /api\.listSkillsFromMarket\s*=\s*[^>]*>\s*(\w+)\.ipcRenderer\.invoke/
  const lineNumber = preloadLines.findIndex(line => listBinding.test(line))
  assert.ok(lineNumber >= 0)
  const binding = listBinding.exec(preloadLines[lineNumber]!)!
  const columnNumber = binding.index + binding[0].indexOf(`${binding[1]}.ipcRenderer`)
  const breakpoint = await live.cdp.send('Debugger.setBreakpointByUrl', { urlRegex: 'bootstrap-preload\\.cjs$', lineNumber, columnNumber }, live.sid)
  let patchError: unknown
  let patched = false
  const paused = async (event: any) => {
    console.log('QA: Market IPC paused')
    try {
      const response = await live.cdp.send('Debugger.evaluateOnCallFrame', { callFrameId: event.callFrames[0].callFrameId, expression: `(() => {
        const ipc = ${binding[1]}.ipcRenderer;
        const invoke = ipc.invoke.bind(ipc);
        const signedIn = { required: false, configured: true, authenticated: true, user: { provider: 'neon', userId: 'qa-user', organizationId: 'qa-company' } };
        globalThis.__marketQA = {
          publications: [], downloads: [], catalog: [${JSON.stringify(summary)}], reads: [],
          listError: null, holdList: false, releaseList: null, authState: signedIn,
          setSignedIn(signedInNow) {
            this.authState = signedInNow ? signedIn : { ...signedIn, authenticated: false, user: undefined };
            ipc.emit('client-auth:state-changed', {}, this.authState);
          },
        };
        ipc.invoke = async (channel, ...args) => {
          const qa = globalThis.__marketQA;
          if (channel === 'skills-market:list') {
            qa.reads.push(args[0] === true);
            if (qa.listError) throw new Error(qa.listError);
            const response = { skills: qa.catalog, total: qa.catalog.length };
            if (qa.holdList) {
              qa.holdList = false;
              return new Promise(resolve => { qa.releaseList = () => resolve(response); });
            }
            return response;
          }
          if (channel === 'skills-market:detail') return ${JSON.stringify(detail)};
          if (channel === 'skills-market:download') { qa.downloads.push(args[0]); return ${JSON.stringify({ bundle, raw, sha256 })}; }
          if (channel === 'client-auth:get-state') return qa.authState;
          if (channel === 'skills-market:publish') {
            qa.publications.push(args[0]);
            if (qa.publications.length === 1) throw new Error('QA review rejected: revise the summary');
            const input = args[0];
            const published = { ...${JSON.stringify(summary)}, ...input.publication, slug: 'qa-upload', sha256: '${'b'.repeat(64)}' };
            qa.catalog = [published, ...qa.catalog];
            return { status: 'published', slug: published.slug, version: published.version, sha256: published.sha256 };
          }
          return invoke(channel, ...args);
        };
      })()` }, live.sid)
      assert.equal(response.exceptionDetails, undefined)
      patched = true
    } catch (error) { patchError = error }
    finally {
      await live.cdp.send('Debugger.removeBreakpoint', { breakpointId: breakpoint.breakpointId }, live.sid)
      await live.cdp.send('Debugger.resume', {}, live.sid)
    }
  }
  live.cdp.on('Debugger.paused', paused)
  await evalOn(live, 'window.electronAPI.listSkillsFromMarket()')
  live.cdp.off('Debugger.paused', paused)
  if (patchError) throw patchError
  assert.ok(patched, 'Fixture Market interception must be installed before UI publication')
  assert.ok(preloadContextId, 'Fixture must be able to update the isolated preload context')
  live.cdp.off('Debugger.scriptParsed', recordPreloadContext)
  await live.cdp.send('Debugger.disable', {}, live.sid)
  async function marketFixture<T = void>(expression: string): Promise<T> {
    const result = await live.cdp.send('Runtime.evaluate', {
      contextId: preloadContextId, expression: `(${expression})(globalThis.__marketQA)`, returnByValue: true,
    }, live.sid)
    assert.equal(result.exceptionDetails, undefined, result.result.description)
    return result.result.value
  }
  async function go(route: string) { await evalOn(live, `window.dispatchEvent(new CustomEvent('craft-agent-navigate', {detail:{route:${JSON.stringify(route)}}}))`) }
  async function click(text: string, selector = 'button') {
    const expression = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e=>e.textContent.trim()===${JSON.stringify(text)})`
    await waitFor(live, expression)
    // The Radix dropdown trigger opens on pointerdown. Ordinary actions use DOM clicks
    // so another Electron acceptance run cannot intercept them by taking desktop focus.
    if (!await evalOn(live, `${expression}.getAttribute('aria-haspopup') === 'menu'`)) {
      await evalOn(live, `${expression}.click()`)
      return
    }
    const point = await evalOn<{x: number; y: number}>(live, `(() => { const element = ${expression}; element.scrollIntoView({block:'center'}); const r = element.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })()`)
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 }, live.sid)
    await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 }, live.sid)
  }
  console.log('QA: Market responses ready')

  const modeTrigger = '[data-tutorial="permission-mode-dropdown"]'
  const executeMode = '[data-tutorial="permission-mode-allow-all"]'
  const isExecuteMode = `document.querySelector(${JSON.stringify(modeTrigger)})?.textContent.includes(${literal('mode.execute')})`
  await waitFor(live, `document.querySelector(${JSON.stringify(modeTrigger)})`)
  await evalOn(live, `document.querySelector(${JSON.stringify(modeTrigger)}).click()`)
  await waitFor(live, `document.querySelector(${JSON.stringify(executeMode)})`)
  await evalOn(live, `document.querySelector(${JSON.stringify(executeMode)}).click()`)
  await waitFor(live, isExecuteMode)

  // Control the 60-second deadline without changing short renderer timers or waiting a minute.
  await evalOn(live, `(() => {
    const now = Date.now;
    const setTimeout = window.setTimeout;
    const clearTimeout = window.clearTimeout;
    const hasFocus = document.hasFocus;
    const timers = new Map();
    let nextId = -1;
    window.marketClock = {
      now: now(), hidden: false, focused: true,
      advance(ms) {
        this.now += ms;
        for (const [id, timer] of timers) {
          if (timer.at > this.now) continue;
          timers.delete(id);
          timer.callback();
        }
      },
      restore() {
        Date.now = now;
        window.setTimeout = setTimeout;
        window.clearTimeout = clearTimeout;
        document.hasFocus = hasFocus;
        delete document.hidden;
      },
    };
    Date.now = () => marketClock.now;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => marketClock.hidden });
    document.hasFocus = () => marketClock.focused;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 60000) return setTimeout(callback, delay, ...args);
      const id = nextId--;
      timers.set(id, { callback, at: marketClock.now + delay });
      return id;
    };
    window.clearTimeout = id => id < 0 ? timers.delete(id) : clearTimeout(id);
  })()`)

  await go('skills')
  await waitFor(live, 'document.body.textContent.includes("QA Consumption")')
  const card = 'Array.from(document.querySelectorAll("article")).find(e=>e.textContent.includes("QA Consumption"))'
  const catalogAlert = 'document.querySelector("main [role=alert]")'
  // Only the timestamp varies. Check the same translated text before and after sign-out.
  const parts = t('skillsHub.lastRefreshed', { time: '__TIME__' }).split('__TIME__').filter(Boolean)
  const showsLastRefresh = `${JSON.stringify(parts)}.every(part => ${catalogAlert}.textContent.includes(part))`
  const searchInput = 'document.querySelector("#skills-hub-search")'
  await click(t('skillsHub.company'))
  await evalOn(live, `${searchInput}.focus()`)
  await live.cdp.send('Input.insertText', { text: 'QA' }, live.sid)
  await waitFor(live, `${searchInput}.value === 'QA'`)
  await marketFixture(`qa => {
    qa.catalog = [...qa.catalog, { ...qa.catalog[0], slug: 'qa-new', displayName: 'QA New' }];
    qa.holdList = true;
  }`)
  await click(t('skillsHub.refresh'))
  await waitFor(live, `document.body.textContent.includes(${literal('skillsHub.refreshing')})`)
  assert.ok(await evalOn(live, `Boolean(${card})`))
  await marketFixture('qa => qa.releaseList()')
  await waitFor(live, 'document.body.textContent.includes("QA New")')
  assert.equal(await evalOn(live, `${searchInput}.value`), 'QA')
  assert.equal(await evalOn(live, 'document.querySelector("main [aria-pressed=true]").textContent'), t('skillsHub.company'))

  await marketFixture(`qa => { qa.listError = 'QA offline'; }`)
  await click(t('skillsHub.refresh'))
  await waitFor(live, `${catalogAlert}?.textContent.includes("QA offline")`)
  assert.ok(await evalOn(live, `Boolean(${card}) && ${showsLastRefresh}`))
  await marketFixture('qa => { qa.listError = null; qa.catalog = qa.catalog.slice(0, 1); }')
  await click(t('common.retry'))
  await waitFor(live, `!${catalogAlert} && !document.body.textContent.includes("QA New")`)
  console.log('PASS manual refresh preserves search, filter and cards, and failed refresh shows the last successful time and retry')

  const reads = () => marketFixture<number>('qa => qa.reads.length')
  const beforePoll = await reads()
  await marketFixture(`qa => { qa.catalog = [...qa.catalog, { ...qa.catalog[0], slug: 'qa-timed', displayName: 'QA Timed' }]; }`)
  await evalOn(live, 'marketClock.advance(59999)')
  assert.equal(await reads(), beforePoll)
  await evalOn(live, 'marketClock.advance(1)')
  await waitFor(live, 'document.body.textContent.includes("QA Timed")')
  const beforeHide = await reads()
  await evalOn(live, `marketClock.hidden = true; document.dispatchEvent(new Event('visibilitychange')); marketClock.advance(60000)`)
  assert.equal(await reads(), beforeHide)
  await marketFixture('qa => { qa.catalog = qa.catalog.slice(0, 1); }')
  await evalOn(live, `marketClock.focused = false; marketClock.hidden = false; document.dispatchEvent(new Event('visibilitychange'))`)
  assert.equal(await reads(), beforeHide)
  await evalOn(live, `marketClock.focused = true; window.dispatchEvent(new Event('focus'))`)
  await waitFor(live, '!document.body.textContent.includes("QA Timed")')
  assert.equal(await reads(), beforeHide + 1)
  assert.ok(await marketFixture<boolean>('qa => qa.reads.slice(1).every(Boolean)'))
  await go('allSessions')
  await waitFor(live, `!${searchInput}`)
  const beforeLeave = await reads()
  await evalOn(live, 'marketClock.advance(60000)')
  assert.equal(await reads(), beforeLeave)
  await go('skills')
  await waitFor(live, card)
  console.log('PASS refresh at 60 seconds, pause while hidden, unfocused or away, and refresh on stale return')

  await marketFixture('qa => { qa.holdList = true; }')
  await click(t('skillsHub.refresh'))
  await evalOn(live, `${card}.querySelector('button').click()`)
  await waitFor(live, 'document.querySelector("[role=dialog]")?.textContent.includes("Ask the user")')
  await marketFixture(`qa => { qa.listError = 'QA anonymous offline'; qa.setSignedIn(false); }`)
  await waitFor(live, `${catalogAlert}?.textContent.includes("QA anonymous offline")`)
  await marketFixture('qa => qa.releaseList()')
  await evalOn(live, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.ok(await evalOn(live, `!${card} && !document.querySelector('[role=dialog]') && !${showsLastRefresh}`))
  await evalOn(live, 'marketClock.restore()')
  await marketFixture('qa => { qa.listError = null; qa.setSignedIn(true); }')
  await waitFor(live, card)
  console.log('PASS account changes clear company cards and detail, even when the new request fails and the old response arrives late')

  await click(t('skillsHub.publish'))
  await click('qa-upload', '[role="menuitem"]')
  await waitFor(live, 'document.querySelector("#skill-market-name") && !document.querySelector("fieldset").disabled')
  const uploadFiles = await evalOn<string>(live, 'document.querySelector("details").textContent')
  assert.ok(uploadFiles.includes('SKILL.md') && uploadFiles.includes('reference.md'))
  assert.equal(await evalOn(live, 'document.querySelector("#skill-market-visibility").textContent'), t('skillsMarket.visibilityCompany'))
  await click(t('skillsMarket.publish'), 'button[type="submit"]')
  await waitFor(live, 'document.querySelector("[role=alert]")?.textContent.includes("QA review rejected")')
  assert.equal(await evalOn(live, 'document.querySelector("#skill-market-name").value'), 'qa-upload')
  await click(t('skillsMarket.publish'), 'button[type="submit"]')
  await waitFor(live, `document.querySelector("[role=dialog]")?.textContent.includes(${literal('skillsMarket.publishedHelp')})`)
  const shot = await live.cdp.send('Page.captureScreenshot', {format:'png'}, live.sid)
  writeFileSync(join(temporaryRoot, 'storyflow-skills-market-published.png'), Buffer.from(shot.data, 'base64'))
  await click(t('skillsMarket.viewMarket'))
  await waitFor(live, 'document.querySelector("main")?.textContent.includes("qa-upload")')
  console.log('PASS upload preview, company audience, rejected upload retry, persistent result and market listing')
  await click(t('skillsHub.publish'))
  await click('qa-upload', '[role="menuitem"]')
  await waitFor(live, 'document.querySelector("#skill-market-version")?.value === "1.0.1"')
  await click(t('common.cancel'), '[role="dialog"] button')
  console.log('PASS next publication keeps audience/license and suggests a new immutable version')

  await evalOn(live, `${card}.querySelector('button').click()`)
  await waitFor(live, 'document.querySelector("[role=dialog]")?.textContent.includes("Ask the user")')
  await click(t('skillsHub.install'), '[role="dialog"] button')
  await waitFor(live, `Array.from(document.querySelectorAll("[role=dialog] button")).some(e=>e.textContent.trim()===${literal('skillsHub.use')})`)
  assert.equal(readFileSync(join(workspace.rootPath, '.pi/skills/qa-consume/SKILL.md'), 'utf8'), markdown)
  await click(t('skillsHub.use'), '[role="dialog"] button')
  await waitFor(live, 'document.querySelector("[contenteditable=true]")?.textContent.includes("qa-consume")')
  await waitFor(live, isExecuteMode)
  console.log('PASS real project installation, Pi discovery and Skill-prefilled task in the remembered mode')

  await go('action/install-skill?' + new URLSearchParams({ slug: summary.slug, version: summary.version, sha256 }))
  await waitFor(live, `document.querySelector("[role=dialog]")?.textContent.includes(${literal('skillsMarket.installTitle')})`)
  await click(t('skillsHub.install'), '[role="dialog"] button')
  await waitFor(live, 'document.querySelector("[role=status]")?.textContent.includes("qa-consume")')
  assert.equal(readFileSync(join(workspace.rootPath, '.pi/skills/qa-consume/SKILL.md'), 'utf8'), markdown)
  console.log('PASS shared-link confirmation and existing Skill preservation')

  await go('skills')
  const installedTab = 'document.querySelector(\'[role="tab"][id$="-trigger-installed"]\')'
  await waitFor(live, installedTab)
  await evalOn(live, `${installedTab}.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}))`)
  const installedSkill = 'Array.from(document.querySelectorAll("#installed-skills-grid article")).find(e=>e.textContent.includes("qa-upload"))'
  await waitFor(live, installedSkill)
  await evalOn(live, `Array.from((${installedSkill}).querySelectorAll('button')).find(b=>b.textContent.trim()===${literal('skillsHub.use')}).click()`)
  await waitFor(live, 'document.querySelector("[contenteditable=true]")?.textContent.includes("qa-upload")')
  await waitFor(live, isExecuteMode)
  console.log('PASS installed Skill starts a new draft in the remembered mode')
} catch (error) {
  if (app) console.error(await evalOn(app, 'document.body.innerText.slice(-7000)'))
  throw error
} finally {
  await app?.close()
  rmSync(fixture, { recursive: true, force: true })
}
