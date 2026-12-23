// input: Real settings controls in Electron with delayed and failing IPC calls
// output: Regression checks for settings recovery and displayed preferences
// pos: Renderer integration tests without a real user profile or updater

import { beforeAll, expect, test } from 'bun:test'
import { build } from 'esbuild'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const entry = `
  import { createRoot } from 'react-dom/client'
  import { initReactI18next } from 'react-i18next'
  import { setupI18nLazy } from '@craft-agent/shared/i18n/lazy'
  import { AiContextSettings } from './AiContextSettings'
  import AppSettingsPage from './AppSettingsPage'
  import { ShortcutsSettingsContent } from './ShortcutsPage'
  import { ClientSignInForm } from '@/components/auth/ClientSignInForm'
  import { UpdateCheckerProvider, useUpdateChecker } from '@/hooks/useUpdateChecker'
  import { Toaster } from 'sonner'
  import { isMac } from '@/lib/platform'

  const root = createRoot(document.getElementById('root'))
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const all = selector => Array.from(document.querySelectorAll(selector))
  const text = () => document.body.textContent
  const button = label => all('button').find(b => b.textContent === label)
  const check = (condition, message) => {
    if (!condition) throw Error(message + ' — ' + text().slice(0, 500))
  }
  async function until(predicate, message) {
    console.log('[settings]', message)
    for (let i = 0; i < 150; i++) {
      if (predicate()) return
      await wait(20)
    }
    check(false, message)
  }
  function edit(input, value) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  function Install() {
    const update = useUpdateChecker()
    return <button disabled={!update.isReadyToInstall} onClick={update.installUpdate}>Install</button>
  }
  window.run = async scenario => {
    const i18n = await setupI18nLazy([initReactI18next])
    if (scenario === 'language') {
      check(document.documentElement.lang === i18n.language, 'initial language')
      await i18n.changeLanguage('zh-Hans')
      check(document.documentElement.lang === 'zh-Hans', 'language change')
      return
    }
    await i18n.changeLanguage('en')
    const writes = []
    let release, readFailed = scenario === 'profile', saveFailed = true, powerFailed = true
    let proxy = { enabled: true, httpProxy: 'http://initial.test' }
    const api = window.electronAPI = {
      readUserProfile: async () => { if (readFailed) throw Error(); return { content: 'A' } },
      readSystemInstructions: async () => ({ content: '' }),
      writeUserProfile: async value => {
        writes.push(value)
        if (value === 'B') await new Promise(resolve => { release = resolve })
        return { success: true }
      },
      writeSystemInstructions: async () => ({ success: !saveFailed }),
      getRuntimeEnvironment: () => 'web',
      getUpdateInfo: async () => ({ downloadState: 'ready', currentVersion: '1' }),
      onUpdateAvailable: () => {}, onUpdateDownloadProgress: () => {},
      getNotificationsEnabled: async () => false,
      getBrowserToolEnabled: async () => false,
      getKeepAwakeWhileRunning: async () => { if (powerFailed) throw Error(); return true },
      getNetworkProxySettings: async () => proxy,
      setNetworkProxySettings: async value => {
        if (value.httpProxy === 'http://one.test' && value.enabled) await new Promise(resolve => { release = resolve })
        proxy = value
      },
      getSendMessageKey: async () => 'cmd-enter',
      signInClient: async () => { throw Error('Invalid email or password') },
      installUpdate: async () => { throw Error('Update cancelled: unsaved document') },
    }
    const fields = () => all('textarea')
    if (scenario === 'profile') {
      root.render(<AiContextSettings />)
      await until(() => button('Retry') && fields().length === 1, 'failed read locked independently')
      readFailed = false
      button('Retry').click()
      await until(() => fields()[0]?.value === 'A', 'reload original')
      edit(fields()[0], 'B')
      await until(() => release, 'first write')
      edit(fields()[0], 'A')
      await wait(550)
      check(writes.join() === 'B', 'no concurrent write')
      release()
      await until(() => writes.join() === 'B,A', 'undo persisted before leaving')
      edit(fields()[0], '  ' + 'a'.repeat(20480) + 'tail  ')
      await until(() => all('mark')[0]?.textContent === 'tail' && text().includes('20480'), 'prompt overflow')
    }
    if (scenario === 'draft') {
      root.render(<AiContextSettings />)
      await until(() => fields().length === 2, 'both editors ready')
      edit(fields()[1], 'draft')
      await until(() => button('Retry'), 'save failure')
      root.render(null)
      await until(() => !fields().length, 'leave settings')
      root.render(<AiContextSettings />)
      await until(() => fields().some(f => f.value === 'draft') && button('Retry'), 'draft restored')
      saveFailed = false
      button('Retry').click()
      await until(() => !button('Retry'), 'retry save')
    }
    if (scenario === 'proxy') {
      root.render(<UpdateCheckerProvider><AppSettingsPage /></UpdateCheckerProvider>)
      const switches = () => all('[role=switch]').map(s => s.getAttribute('aria-checked')).join()
      await until(() => switches() === 'false,false,true' && button('Retry'), 'independent settings')
      powerFailed = false
      button('Retry').click()
      await until(() => switches() === 'false,true,false,true', 'recover power')
      release = null
      edit(all('input')[0], 'http://one.test')
      await until(() => button('Save'), 'dirty proxy')
      button('Save').click()
      await until(() => release, 'saving proxy')
      edit(all('input')[0], 'http://two.test')
      release()
      await until(() => button('Save') && all('input')[0].value === 'http://two.test', 'keep newer edit')
      edit(all('input')[0], 'invalid')
      await wait(20)
      all('[role=switch]').at(-1).click()
      await until(() => !all('input').length, 'hidden addresses')
      button('Save').click()
      await until(() => !proxy.enabled, 'disable invalid proxy')
    }
    if (scenario === 'shortcuts') {
      root.render(<ShortcutsSettingsContent />)
      await until(() => text().includes(i18n.t('shortcuts.sendMessage') + (isMac ? '⌘' : 'Ctrl') + 'Enter' + i18n.t('shortcuts.newLine') + 'Enter'), 'send preference')
    }
    if (scenario === 'login') {
      root.render(<ClientSignInForm emailPasswordEnabled emailSignUpEnabled={false} presentation="settings" />)
      await until(() => all('form').length, 'sign in')
      all('form')[0].dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await until(() => text().includes(i18n.t('settings.invalidLogin')), 'closed registration')
    }
    if (scenario === 'install') {
      root.render(<UpdateCheckerProvider><Install /><Toaster /></UpdateCheckerProvider>)
      await until(() => button('Install')?.disabled === false, 'ready')
      const installing = i18n.t('toast.installingUpdate')
      const failed = i18n.t('toast.failedToInstallUpdate')
      api.installUpdate = () => new Promise((_, reject) => { release = reject })
      button('Install').click()
      await until(() => text().includes(installing), 'installation notice')
      release(Error('Update cancelled: unsaved document'))
      await until(() => !text().includes(installing), 'cancel installation')
      check(!text().includes(failed) && !button('Install').disabled, 'ready after cancel')
      api.installUpdate = async () => { throw Error('disk') }
      button('Install').click()
      await until(() => text().includes(failed), 'install failure')
      check(!text().includes(installing), 'replace installing notice')
    }
  }
`

let source: string

beforeAll(async () => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: resolve(import.meta.dir, '..'), loader: 'tsx' },
    loader: { '.png': 'dataurl' }, bundle: true, write: false, jsx: 'automatic',
    alias: { '@': resolve(import.meta.dir, '../../..') },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'omit-unrelated-shell',
      setup(builder) {
        builder.onResolve({ filter: /^(@craft-agent\/ui|@\/actions|@\/components\/settings|@\/components\/app-shell\/PanelHeader|@\/components\/ui\/HeaderMenu|@\/lib\/navigate|\.\/FreeConversationStorageSettings)$/ },
          args => ({ path: args.path, namespace: 'shell' }))
        builder.onLoad({ filter: /.*/, namespace: 'shell' }, args => ({
          resolveDir: resolve(import.meta.dir, '../../../components/settings'),
          contents: args.path === '@/components/settings'
            ? ['SettingsCard', 'SettingsRow', 'SettingsSection', 'SettingsInput', 'SettingsTextarea', 'SettingsToggle'].map(name => "export * from './" + name + "'").join('\n')
            : `export const PanelHeader = () => null, HeaderMenu = PanelHeader, Spinner = PanelHeader,
              FreeConversationStorageSettings = PanelHeader, actionsByCategory = {}, useActionLabel = PanelHeader,
              routes = { view: { settings: PanelHeader } }`,
        }))
      },
    }],
  })
  source = bundle.outputFiles[0]!.text
}, 30000)

const cases = {
  language: 'syncs document language on startup and switch',
  profile: 'locks unread profiles, serializes undo and identifies the prompt cutoff',
  draft: 'retains failed instruction drafts across navigation and retries',
  proxy: 'loads toggles independently and preserves edits while saving a proxy',
  shortcuts: 'matches the configured send and newline keys',
  login: 'offers a valid next step when registration is disabled',
  install: 'dismisses cancelled installs and replaces failed install notifications',
}

for (const [scenario, title] of Object.entries(cases)) {
  test(title, () => runScenario(scenario), 40000)
}

async function runScenario(scenario: string) {
  const dir = await mkdtemp(join(tmpdir(), 'settings-recovery-'))
  try {
    await writeFile(join(dir, 'index.html'), '<div id="root"></div>')
    const script = join(dir, 'run.cjs')
    await writeFile(script, `
      const { app, BrowserWindow } = require('electron')
      app.dock?.hide()
      app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))})
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
        win.webContents.on('console-message', event => console.log(event.message))
        await win.loadFile(${JSON.stringify(join(dir, 'index.html'))})
        await win.webContents.executeJavaScript(${JSON.stringify(source)})
        await win.webContents.executeJavaScript("window.run('${scenario}')")
        app.quit()
      }).catch(error => { console.error(error); app.exit(1) })
    `)
    const binary = require('electron') as string
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = Bun.spawnSync([binary, ...(process.platform === 'linux' ? ['--no-sandbox'] : []), script], { env, timeout: 30000 })
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
