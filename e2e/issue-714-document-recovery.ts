// input: Built Electron app, isolated project fixture, and a retained Electron profile
// output: Forced-termination recovery, external-change protection, cleanup, and prompt screenshot
// pos: Issue #714 desktop acceptance, with synthetic manuscript content only

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { launchApp, evalOn, waitFor, type LaunchedApp } from './perf/launch'

const root = resolve(import.meta.dirname, '..')
const gitTmp = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'tmp'], { cwd: root, encoding: 'utf8' }).trim()
const fixture = join(gitTmp, 'issue-714-e2e-fixture')
const evidence = process.env.CRAFT_E2E_EVIDENCE_DIR ?? join(gitTmp, 'issue-714')
const profile = join(fixture, 'electron-profile')
let app: LaunchedApp | undefined

function killHard(): void {
  if (!app) return
  if (app.proc.exitCode === null && app.proc.signalCode === null) app.proc.kill('SIGKILL')
  app.cdp.close()
  app = undefined
}

async function relaunch(configDir: string): Promise<LaunchedApp> {
  app = await launchApp(configDir, { userDataDir: profile, preserveServerLockState: true })
  await waitFor(app, `window.electronAPI && document.querySelector('[data-tutorial="activity-profile"]')`, 30_000, 'app shell')
  return app
}

async function openProject(live: LaunchedApp, workspaceId: string): Promise<void> {
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  await evalOn(live, `window.electronAPI.switchWorkspace(${JSON.stringify(workspaceId)})`)
  await evalOn(live, `(() => { const u=new URL(location.href); u.search=new URLSearchParams({workspaceId:${JSON.stringify(workspaceId)},ws:${JSON.stringify(workspaceId)},route:'writing'}).toString(); location.href=u.href })()`)
  await waitFor(live, `document.querySelector('[data-testid="expand-right-workspace"]')`, 15_000, 'writing workspace')
  await evalOn(live, `document.querySelector('[data-testid="expand-right-workspace"]')?.click()`)
  await evalOn(live, `document.querySelector('[data-panel-role="writing-file-tabs"] button[data-testid="toggle-directory"][aria-expanded="false"]')?.click()`)
}

async function openFile(live: LaunchedApp, name: string): Promise<void> {
  const row = `Array.from(document.querySelectorAll('[role="treeitem"]')).find(e=>e.textContent.includes(${JSON.stringify(name)}))`
  await waitFor(live, row, 10_000, `${name} in project tree`)
  await evalOn(live, `${row}.click()`)
  await waitFor(live, `document.querySelector('[data-document-path$="/${name}"]')`, 10_000, `${name} editor`)
  await waitFor(live, `document.querySelector('[data-document-path$="/${name}"] [contenteditable="true"]')`, 10_000, `${name} editable editor`)
}

async function waitForRecovery(live: LaunchedApp, path: string, expected: boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const found = await evalOn<boolean>(live, `(async()=> (await window.electronAPI.listDocumentRecoveries()).some(item=>item.path===${JSON.stringify(path)}))()`)
    if (found === expected) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function makeFailedDraft(live: LaunchedApp, name: string, path: string, content: string): Promise<void> {
  await openFile(live, name)
  // The writer uses an atomic rename, so make the containing project directory read-only.
  chmodSync(dirname(path), 0o555)
  await evalOn(live, `document.querySelector('[data-document-path$="/${name}"] [contenteditable="true"]')?.focus()`)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End' }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End' }, live.sid)
  await live.cdp.send('Input.insertText', { text: content }, live.sid)
  await waitForRecovery(live, path, true, 'recovery copy after failed save')
  const records = await evalOn<Array<{ path: string; content: string }>>(live, 'window.electronAPI.listDocumentRecoveries()')
  console.log('recovery records', JSON.stringify(records))
  assert.equal(records.find(item => item.path === path)?.content.includes(content), true)
}

async function main(): Promise<void> {
  rmSync(fixture, { recursive: true, force: true })
  mkdirSync(evidence, { recursive: true })
  try {
    execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
    const configPath = join(fixture, 'config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    const project = config.workspaces[0]
    const manuscript = join(project.rootPath, 'recovery.md')
    const recoveredText = '# 合成稿件\n\n这是强制结束前未保存的正文。'
    writeFileSync(manuscript, '# 合成稿件\n\n这是原始正文。\n')

    const live = await relaunch(fixture)
    await openProject(live, project.id)
    await makeFailedDraft(live, 'recovery.md', manuscript, '这是强制结束前未保存的正文。')
    killHard()
    chmodSync(dirname(manuscript), 0o755)

    const restarted = await relaunch(fixture)
    await openProject(restarted, project.id)
    await waitFor(restarted, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'recovery prompt after forced termination')
    console.log('PASS: recovery prompt shown after forced termination')
    const preview = await evalOn<string>(restarted, `document.querySelector('[data-testid="document-recovery-preview"]')?.textContent || ''`)
    assert.match(preview, /合成稿件/)
    const shot = await restarted.cdp.send('Page.captureScreenshot', { format: 'png' }, restarted.sid)
    writeFileSync(join(evidence, 'recovery-prompt.png'), Buffer.from(shot.data, 'base64'))
    await evalOn(restarted, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/恢复稿件|Restore/.test(b.textContent))?.click()`)
    await waitFor(restarted, `document.querySelector('[data-document-path$="/recovery.md"] [contenteditable="true"]')?.textContent.includes('强制结束前未保存')`, 10_000, 'restored manuscript')
    await evalOn(restarted, `document.querySelector('[data-document-path$="/recovery.md"] [contenteditable="true"]')?.focus()`)
    await restarted.cdp.send('Input.insertText', { text: ' 权限已恢复后继续输入。' }, restarted.sid)
    const cleanupDeadline = Date.now() + 10_000
    while (Date.now() < cleanupDeadline) {
      if (await evalOn<boolean>(restarted, `(async()=> (await window.electronAPI.listDocumentRecoveries()).length===0)()`)) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await waitForRecovery(restarted, manuscript, false, 'recovery removed after autosave')
    assert.match(readFileSync(manuscript, 'utf8'), /权限已恢复后继续输入/)
    assert.equal(existsSync(join(profile, 'document-recovery')), true)
    assert.equal((await evalOn<Array<unknown>>(restarted, 'window.electronAPI.listDocumentRecoveries()')).length, 0)
    console.log('PASS: failed save, SIGKILL, restart prompt, complete restore, direct typing autosaves, and copy cleanup')

    const external = join(project.rootPath, 'external.md')
    killHard()
    writeFileSync(external, '# 外部修改前\n')
    const externalDraft = await relaunch(fixture)
    await openProject(externalDraft, project.id)
    await makeFailedDraft(externalDraft, 'external.md', external, '恢复副本内容')
    killHard()
    chmodSync(dirname(external), 0o755)
    writeFileSync(external, '# 外部程序修改后的正文\n')

    const externalRestart = await relaunch(fixture)
    await openProject(externalRestart, project.id)
    await waitFor(externalRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'external-change recovery prompt')
    console.log('PASS: external recovery prompt shown after restart')
    await evalOn(externalRestart, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/恢复稿件|Restore/.test(b.textContent))?.click()`)
    await waitFor(externalRestart, `document.querySelector('[role="dialog"]')?.textContent.includes('其他程序修改') || document.querySelector('[role="dialog"]')?.textContent.includes('modified')`, 10_000, 'external-change warning')
    assert.equal(readFileSync(external, 'utf8'), '# 外部程序修改后的正文\n')
    await evalOn(externalRestart, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/载入副本并保留外部修改|external/i.test(b.textContent))?.click()`)
    await waitFor(externalRestart, `document.querySelector('[data-document-path$="/external.md"] [contenteditable="true"]')?.textContent.includes('恢复副本内容')`, 10_000, 'external recovery loaded without overwrite')
    assert.equal(readFileSync(external, 'utf8'), '# 外部程序修改后的正文\n')
    console.log('PASS: external edit warns, keeps disk bytes, and loads recovery only after explicit choice')

    // A fresh failed copy verifies the explicit discard path independently.
    await evalOn(externalRestart, `(async()=>{for(const item of await window.electronAPI.listDocumentRecoveries()){if(item.path===${JSON.stringify(external)}) await window.electronAPI.deleteDocumentRecovery(item.id)}})()`)
    await waitForRecovery(externalRestart, external, false, 'external test copy cleanup')
    killHard()
    writeFileSync(external, '# 放弃副本测试正文\n')
    const discardDraft = await relaunch(fixture)
    await openProject(discardDraft, project.id)
    await makeFailedDraft(discardDraft, 'external.md', external, '这份副本将被放弃')
    killHard()
    chmodSync(dirname(external), 0o755)
    const discardRestart = await relaunch(fixture)
    await openProject(discardRestart, project.id)
    await waitFor(discardRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'discard recovery prompt')
    await evalOn(discardRestart, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/放弃副本|Discard/.test(b.textContent))?.click()`)
    await waitForRecovery(discardRestart, external, false, 'recovery removed after discard')
    console.log('PASS: explicit discard removes the recovery copy')
  } finally {
    if (app) await app.close().catch(() => killHard())
    try { rmSync(fixture, { recursive: true, force: true }) } catch (error) { console.log('fixture cleanup deferred', String(error)) }
  }
}

await main()
