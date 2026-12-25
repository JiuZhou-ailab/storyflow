// input: Real global search dialog and session-list search hook with deferred searches in Chromium
// output: Selectable results before and during a query change, and the scans each change stops
// pos: Guards against opening stale body hits while the next search is pending
import { expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

it('drops stale hits, retries failures, pages files and scopes conversation highlights', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'global-search-ui-'))
  try {
    // A one-shot build avoids esbuild's shared Node subprocess pipes under Bun.
    const bundle = Bun.spawnSync([
      process.execPath, 'run', '--silent', 'esbuild',
      '--bundle', '--platform=browser', '--format=iife', '--loader=tsx',
      `--tsconfig=${join(import.meta.dir, '../../../../../tsconfig.json')}`,
    ], {
      cwd: import.meta.dir,
      stdin: Buffer.from(`
        import React from 'react'; import {createRoot} from 'react-dom/client';
        import {getDefaultStore} from 'jotai'
        import {sessionMetaMapAtom} from '@/atoms/sessions'
        import {GlobalSearchDialog} from '../GlobalSearchDialog'
        getDefaultStore().set(sessionMetaMapAtom, new Map([
          ['s1', {id: 's1', name: 'Notes', workspaceId: 'w'}],
        ]))
        import {useSessionSearchTarget} from '@/hooks/useSessionSearchTarget'
        import {sessionSearchTargetAtom, sessionListSearchQueryAtom} from '@/atoms/session-list-search'
        import {useSessionSearch} from '@/hooks/useSessionSearch'
        let failed = false
        const listSearches = window.listSearches = []
        window.electronAPI = {
          cancelWorkspaceSearch: async id => {
            const search = listSearches.find(item => item.id === id)
            if (search) search.cancelled = true
          },
          searchSessionContent: async (_workspace, query, id) => {
            const search = {id, query, cancelled: false}
            listSearches.push(search)
            if (query.startsWith('慢')) await new Promise(() => {})
            return []
          },
          searchWorkspace: async ({query, documentOffset}) => {
            if (query === '缺失') {
              if (!failed) { failed = true; return {status: 'unavailable', hits: []} }
              return {status: 'complete', hits: []}
            }
            if (query === '仅跳过') return {status: 'complete', hits: [], skippedDocuments: ['cover.png']}
            if (query === '正文') {
              const hits = Array.from({length: documentOffset ? 1 : 50}, (_, i) => {
                const path = 'chapter-' + (documentOffset + i) + '.md'
                return {kind:'document', path, relativePath:path, snippet:'正文', matchCount:7, lineNumber:3}
              })
              return {status:'complete', hits, remainingDocuments:documentOffset ? 0 : 1, skippedDocuments:['large.md']}
            }
            if (query !== '苏白') return new Promise(() => {})
            return {status: 'complete', hits: [
              {kind: 'session', sessionId: 's1', snippet: '苏白的动机', matchCount: 1},
            ]}
          },
        }
        function ListSearch() {
          const [query, setQuery] = React.useState('')
          window.searchList = setQuery
          const {isSearchingContent} = useSessionSearch({items: [], searchActive: true, searchQuery: query, workspaceId: 'w'})
          return <output data-list-searching={isSearchingContent} />
        }
        function Shell() {
          const [open, setOpen] = React.useState(true)
          const [focused, focus] = React.useState(null)
          const {active, setTarget} = useSessionSearchTarget('w', focused)
          window.showSearch = () => setOpen(true)
          window.focusSession = focus
          window.target = () => getDefaultStore().get(sessionSearchTargetAtom)
          window.openHit = (workspaceId, sessionId, query) => {
            setTarget({workspaceId, sessionId, query})
            if (focused === sessionId) return
            setTimeout(() => {
              getDefaultStore().set(sessionListSearchQueryAtom, '')
              focus(sessionId)
            }, 25)
          }
          return <>
            <GlobalSearchDialog open={open} onOpenChange={setOpen} workspaceId="w"
              workspaces={[]} novelFiles={[]} formatNovelFileTitle={file => file.relativePath}
              onOpenNovelFile={(path, target) => { window.opened = [path, target.query, target.lineNumber] }}
              onOpenSession={window.openHit} />
            <output data-focused={focused} data-active={Boolean(active)} />
            <ListSearch />
          </>
        }
        createRoot(document.getElementById('root')).render(<Shell />)
      `),
      stdout: 'pipe', stderr: 'pipe', timeout: 5_000,
    })
    expect(bundle.exitCode, `esbuild ${bundle.signalCode ?? ''}\n${bundle.stderr.toString()}`).toBe(0)
    const checks = `async () => {
      async function waitFor(selector) {
        for (let i = 0; i < 200; i++) {
          const node = document.querySelector(selector)
          if (node) return node
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        throw new Error('Missing ' + selector + ' in ' + document.body.innerText)
      }
      let input = await waitFor('input')
      function search(query) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, query)
        input.dispatchEvent(new Event('input', {bubbles: true}))
      }
      search('苏白')
      await waitFor('[data-value="session:s1"]')
      search('月亮')
      await waitFor('[data-global-search-state="searching"]')
      const stale = document.querySelectorAll('[cmdk-item]').length
      search('缺失')
      await waitFor('[data-global-search-state="unavailable"]')
      const falseEmpty = !!document.querySelector('[cmdk-empty]')
      ;(await waitFor('[role="status"] + button')).click()
      await waitFor('[cmdk-empty]')
      search('仅跳过')
      const skippedOnly = (await waitFor('details li')).textContent
      const emptyWithSkipped = !!document.querySelector('[cmdk-empty]')
      search('正文')
      await waitFor('[data-value="more:files"]')
      const skipped = document.querySelector('details li')?.textContent
      ;(await waitFor('[data-value="more:files"]')).click()
      await waitFor('[data-value="file:chapter-49.md"]')
      ;(await waitFor('[data-value="more:documents"]')).click()
      const last = await waitFor('[data-value="file:chapter-50.md"]')
      const files = document.querySelectorAll('[data-value^="file:"]').length
      last.click()
      await waitFor('body:not(:has([role="dialog"]))')
      window.showSearch()
      input = await waitFor('input')
      search('苏白')
      ;(await waitFor('[data-value="session:s1"]')).click()
      await waitFor('[data-active="true"]')
      const query = window.target()?.query
      await waitFor('body:not(:has([role="dialog"]))')
      document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))
      await waitFor('[data-active="false"]')
      const escaped = window.target()
      window.openHit('w', 's1', '苏白')
      await waitFor('[data-active="true"]')
      window.focusSession('s2')
      await waitFor('[data-focused="s2"]')
      window.focusSession('s1')
      await waitFor('[data-focused="s1"]')
      async function searchList(query) {
        window.searchList(query)
        for (let i = 0; i < 100 && !window.listSearches.some(item => item.query === query); i++) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
      await searchList('慢一')
      await searchList('慢二')
      await searchList('完成')
      await waitFor('[data-list-searching="false"]')
      window.searchList('')
      await new Promise(resolve => setTimeout(resolve, 50))
      const list = window.listSearches.map(item => [item.query, item.cancelled])
      return {list, uniqueIds: new Set(window.listSearches.map(item => item.id)).size, skippedOnly, emptyWithSkipped, stale, falseEmpty, skipped, files, query, escaped, returned:window.target(), opened:window.opened}
    }`
    // Use a secure context for the dialog's crypto.randomUUID() request IDs.
    await writeFile(join(dir, 'index.html'), '<div id="root"></div>')
    const script = join(dir, 'run.cjs')
    await writeFile(script, `const {app,BrowserWindow}=require('electron');
app.setPath('userData',${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,backgroundThrottling:false}});
 await win.loadFile(${JSON.stringify(join(dir, 'index.html'))});
 await win.webContents.executeJavaScript(${JSON.stringify(bundle.stdout.toString())});
 console.log('RESULT:'+JSON.stringify(await win.webContents.executeJavaScript(${JSON.stringify(`(${checks})()`)})));
 app.quit();
}).catch(error=>{console.error(error);app.exit(1)});`)
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
    // Other suites mock electron globally; resolve its binary in a fresh Bun process.
    const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
    expect(binary.exitCode, binary.stderr.toString()).toBe(0)
    const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], { env, stdout: 'pipe', stderr: 'pipe' })
    const timer = setTimeout(() => child.kill(), 25_000)
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    clearTimeout(timer)
    expect(exit, stderr).toBe(0)
    const result = JSON.parse(stdout.split('RESULT:')[1]!.trim())
    expect(result).toEqual({
      // Only scans still running are stopped; a finished one has nothing to cancel.
      list: [['慢一', true], ['慢二', true], ['完成', false]], uniqueIds: 3,
      skippedOnly: 'cover.png', emptyWithSkipped: true,
      stale: 0, falseEmpty: false, skipped: 'large.md', files: 51,
      query: '苏白', escaped: null, returned: null, opened: ['chapter-50.md', '正文', 3],
    })
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 30_000)
