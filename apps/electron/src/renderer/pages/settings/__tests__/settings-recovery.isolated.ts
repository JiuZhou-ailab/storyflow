// input: Real settings controls in Electron with delayed and failing IPC calls
// output: Regression checks for settings recovery and displayed preferences
// pos: Renderer integration tests without a real user profile or updater

import { beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Render the exact bindings from the settings overlay without booting the workspace.
const settings = readFileSync(new URL('../AiSettingsPage.tsx', import.meta.url), 'utf8')
const wizardElement = settings.match(/<OnboardingWizard[\s\S]*?\/>/)![0]

const main = readFileSync(new URL('../../../main.tsx', import.meta.url), 'utf8')
const bootstrap = main.slice(main.indexOf('function AppLoadingFallback'), main.indexOf('function Root()'))

const entry = `
  import React from 'react'
  import { useTranslation } from 'react-i18next'
  ${bootstrap}
  import { OnboardingWizard } from '@/components/onboarding/OnboardingWizard'
  import { useOnboarding } from '@/hooks/useOnboarding'
  import { CredentialsStep } from '@/components/onboarding/CredentialsStep'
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
      getBrowserDiagnosticsEnabled: async () => false,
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
    if (scenario === 'bootstrap') {
      let notify, subscriptions = 0, reads = 0
      api.onClientAuthStateChanged = fn => { subscriptions++; notify = fn; return () => { notify = null } }
      api.getClientAuthState = async () => {
        if (++reads === 1) throw Error('offline')
        return new Promise(resolve => { release = resolve })
      }
      root.render(<ClientAuthBootstrap>workspace</ClientAuthBootstrap>)
      const retry = () => button(i18n.t('common.retry'))
      await until(() => text().includes('offline') && retry(), 'retry after error')
      retry().click()
      await until(() => reads === 2 && !retry(), 'retry pending')
      const stale = release
      await wait(5100)
      await until(retry, 'retry after timeout')
      retry().click()
      await until(() => reads === 3, 'third read')
      check(subscriptions === 1, 'stable subscription')
      notify({ required: false })
      await until(() => text() === 'workspace', 'auth event during retry')
      stale({ required: true })
      release({ required: true })
      await wait(50)
      check(text() === 'workspace', 'late reads ignored')
    }
    if (scenario === 'gitBash') {
      let checks = 0
      api.checkGitBash = async () => { checks++; return { platform: 'win32', found: false } }
      api.browseForGitBash = async () => 'bad-path'
      api.setGitBashPath = async path => ({ success: path === 'bash.exe', error: 'invalid fixture' })
      api.onClaudeOAuthCompleted = () => () => {}
      function Setup() {
        const apiSetupOnboarding = useOnboarding({ onComplete() {} })
        const isDirectEdit = false, editInitialValues = undefined, handleApiSetupFinish = () => {}
        return (${wizardElement})
      }
      root.render(<Setup />)
      const action = name => button(i18n.t('onboarding.gitBash.' + name))
      await until(() => action('recheck'), 'Windows warning')
      action('recheck').click()
      await until(() => checks === 2 && action('browse'), 'recheck Git Bash')
      action('browse').click()
      await until(() => action('useThisPath'), 'browse path')
      action('useThisPath').click()
      await until(() => text().includes('invalid fixture'), 'path error')
      edit(all('input')[0], 'bash.exe')
      await until(() => !text().includes('invalid fixture'), 'clear path error')
      action('useThisPath').click()
      await until(() => document.querySelector('#api-key'), 'continue with valid path')
    }
    if (scenario === 'reset') {
      let wizard
      api.checkGitBash = async () => ({ platform: 'darwin', found: true })
      api.clearClaudeOAuthState = async () => {}
      api.onClaudeOAuthCompleted = () => () => {}
      api.testLlmConnectionSetup = () => new Promise(resolve => { release = resolve })
      api.setupLlmConnection = async data => { writes.push(data.slug); return { success: true } }
      function Harness() {
        wizard = useOnboarding({ onComplete() {} })
        return wizard.state.step
      }
      root.render(<Harness />)
      await until(() => wizard && !wizard.state.isCheckingGitBash, 'ready')
      const pending = wizard.handleSubmitCredential({ apiKey: 'fixture' })
      wizard.reset()
      release({ success: true })
      await pending
      await wait(30)
      check(!writes.length && text() === 'credentials', 'discard closed validation')
    }
    if (scenario === 'oauthCancel') {
      let wizard, claudeCompleted, releaseCopilot, releaseExchange
      api.checkGitBash = async () => ({ platform: 'darwin', found: true })
      api.clearClaudeOAuthState = async () => {}
      api.startClaudeOAuth = async () => ({ success: true })
      api.startCopilotOAuth = async () => new Promise(resolve => { releaseCopilot = resolve })
      api.exchangeClaudeCode = async () => new Promise(resolve => { releaseExchange = resolve })
      api.onCopilotDeviceCode = () => () => {}
      api.testLlmConnection = async () => ({ success: true })
      api.onClaudeOAuthCompleted = callback => {
        claudeCompleted = callback
        return () => { claudeCompleted = null }
      }
      api.setupLlmConnection = async data => {
        writes.push(data.slug)
        return { success: true }
      }
      function Harness() {
        wizard = useOnboarding({ onComplete() {} })
        return wizard.state.step
      }
      root.render(<Harness />)
      await until(() => wizard && !wizard.state.isCheckingGitBash, 'OAuth harness ready')

      await wizard.handleStartOAuth('claude_oauth')
      await until(() => claudeCompleted, 'Claude OAuth callback subscribed')
      await wizard.handleCancelOAuth()
      claudeCompleted({ success: true, connectionSlug: 'claude-max' })
      await wait(30)
      check(!writes.length && wizard.state.step === 'credentials', 'cancelled Claude callback ignored')

      await wizard.handleStartOAuth('claude_oauth')
      await until(() => claudeCompleted, 'Claude OAuth callback resubscribed')
      wizard.reset()
      claudeCompleted({ success: true, connectionSlug: 'claude-max' })
      await wait(30)
      check(!writes.length && wizard.state.step === 'credentials', 'reset Claude callback ignored')

      const copilot = wizard.handleStartOAuth('pi_copilot_oauth')
      await until(() => releaseCopilot, 'Copilot OAuth pending')
      await wizard.handleCancelOAuth()
      releaseCopilot({ success: true })
      await copilot
      await wait(30)
      check(!writes.length && wizard.state.step === 'credentials', 'late Copilot OAuth ignored')

      const exchange = wizard.handleSubmitAuthCode('fixture-code')
      await until(() => releaseExchange, 'Claude code exchange pending')
      await wizard.handleCancelOAuth()
      releaseExchange({ success: true })
      await exchange
      await wait(30)
      check(!writes.length && wizard.state.step === 'credentials', 'late Claude code exchange ignored')
    }
    if (scenario === 'tiers' || scenario === 'defaultModel') {
      const pending = {}
      api.getPiProviderModels = provider => new Promise(resolve => { pending[provider] = resolve })
      const models = ['pi/a', 'pi/b', 'pi/c']
      const respond = (provider, ids) => pending[provider]({ models: ids.map(id => ({ id, name: id })) })
      root.render(<CredentialsStep apiSetupMethod="pi_api_key" status="idle" onBack={() => {}}
        editInitialValues={{ activePreset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', models, defaultModel: 'pi/b' }}
        onSubmit={data => writes.push(data)} />)
      await until(() => pending.groq, 'Groq pending')
      const submit = () => all('form')[0].requestSubmit()
      if (scenario === 'tiers') {
        edit(document.querySelector('#base-url'), 'https://api.deepseek.com')
        await until(() => pending.deepseek, 'DeepSeek pending')
        submit()
        check(!writes.length && document.querySelector('[form=api-key-form]').disabled, 'locked while loading')
        respond('deepseek', ['pi/deep'])
        await until(() => text().includes('pi/deep'), 'DeepSeek loaded')
        respond('groq', models)
        await wait(50)
        submit()
        check(writes[0]?.piAuthProvider === 'deepseek' && writes[0].models.join() === 'pi/deep,pi/deep,pi/deep', 'ignore late Groq')
      } else {
        respond('groq', models)
        await until(() => text().includes('pi/b'), 'tiers loaded')
        submit()
        check(writes[0]?.connectionDefaultModel === 'pi/b', 'preserve separate default')
      }
    }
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
      await until(() => switches() === 'false,false,false,true' && button('Retry'), 'independent settings')
      powerFailed = false
      button('Retry').click()
      await until(() => switches() === 'false,true,false,false,true', 'recover power')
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
      const placeholder = () => all('input[autocomplete=username]')[0]?.placeholder
      check(placeholder() === 'email@example.com', 'email example: ' + placeholder())
      root.render(<ClientSignInForm emailPasswordEnabled usernameLoginEnabled emailSignUpEnabled={false} presentation="settings" />)
      await until(() => placeholder() === 'username 或 email@example.com', 'generic username example')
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
  bootstrap: 'retries failed and hung startup reads without losing auth events',
  gitBash: 'wires Git Bash controls in the settings overlay',
  reset: 'discards validation after closing setup',
  oauthCancel: 'ignores cancelled and reset OAuth completions',
  tiers: 'ignores stale provider models and blocks pending submits',
  defaultModel: 'retains a selected default independently of tier order',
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
