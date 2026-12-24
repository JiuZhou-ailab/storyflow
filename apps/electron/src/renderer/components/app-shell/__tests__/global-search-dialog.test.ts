// input: Real global search dialog with a deferred workspace search in Chromium
// output: Selectable results before and during a query change
// pos: Guards against opening stale body hits while the next search is pending
import { expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

it('drops selectable body hits before the next query returns', async () => {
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
        window.electronAPI = {
          cancelWorkspaceSearch: async () => {},
          searchWorkspace: async ({query}) => {
            if (query !== '苏白') return new Promise(() => {})
            return {status: 'complete', hits: [
              {kind: 'session', sessionId: 's1', snippet: '苏白的动机', matchCount: 1},
            ]}
          },
        }
        createRoot(document.getElementById('root')).render(
          <GlobalSearchDialog open workspaceId="w" workspaces={[]} novelFiles={[]} />
        )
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
      const input = await waitFor('input')
      function search(query) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, query)
        input.dispatchEvent(new Event('input', {bubbles: true}))
      }
      search('苏白')
      await waitFor('[data-value="session:s1"]')
      search('月亮')
      await waitFor('[data-global-search-state="searching"]')
      return document.querySelectorAll('[cmdk-item]').length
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
    expect(result).toBe(0)
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 30_000)
