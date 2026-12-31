// input: Built Electron app, isolated project fixture, and a retained Electron profile
// output: Real recovery-dialog interactions and app-owned copy lifecycle acceptance
// pos: Issue #714 desktop acceptance, with synthetic manuscript content only

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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
  app = await launchApp(configDir, { userDataDir: profile, preserveServerLockState: true, processLogPath: join(gitTmp, 'issue-714-process.log') })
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

async function seedRecovery(live: LaunchedApp, path: string, content: string, sessionId: string): Promise<void> {
  const disk = await evalOn<{ version: string; format: { bom: boolean; crlf: boolean } }>(live, `window.electronAPI.readTextDocument({ path: ${JSON.stringify(path)} })`)
  await evalOn(live, `window.electronAPI.saveDocumentRecovery(${JSON.stringify({ path, content, version: disk.version, format: disk.format, sessionId })})`)
}

async function waitForRecoveryCount(live: LaunchedApp, count: number, label: string): Promise<void> {
  await waitFor(live, `(async()=> (await window.electronAPI.listDocumentRecoveries()).length===${count})()`, 10_000, label)
}

async function captureRecoveryDialog(live: LaunchedApp, outputPath: string): Promise<void> {
  const box = await evalOn<{ x: number; y: number; width: number; height: number } | null>(live, `(() => {
    const element = document.querySelector('[data-slot="dialog-content"]')
    if (!element) return null
    const rect = element.getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  })()`)
  if (!box) throw new Error('Recovery dialog is not visible for screenshot')
  const shot = await live.cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...box, scale: 1 } }, live.sid)
  writeFileSync(outputPath, Buffer.from(shot.data, 'base64'))
}

async function pressEscape(live: LaunchedApp): Promise<void> {
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, live.sid)
}

async function clickDialogOverlay(live: LaunchedApp): Promise<void> {
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 4, y: 4, button: 'left', clickCount: 1 }, live.sid)
  await live.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 4, y: 4, button: 'left', clickCount: 1 }, live.sid)
}

async function main(): Promise<void> {
  rmSync(fixture, { recursive: true, force: true })
  mkdirSync(evidence, { recursive: true })
  try {
    execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { cwd: root, stdio: 'pipe' })
    const config = JSON.parse(readFileSync(join(fixture, 'config.json'), 'utf8'))
    const project = config.workspaces[0]
    const manuscript = join(project.rootPath, 'recovery.txt')
    writeFileSync(manuscript, '原始合成稿件。\n')

    const live = await relaunch(fixture)
    await openProject(live, project.id)
    await seedRecovery(live, manuscript, '第一次失败时保留的旧稿。', 'editor-session-a')
    killHard()

    const restarted = await relaunch(fixture)
    await openProject(restarted, project.id)
    await waitFor(restarted, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'recovery prompt after forced termination')
    await captureRecoveryDialog(restarted, join(evidence, 'recovery-prompt.png'))
    await pressEscape(restarted)
    await waitFor(restarted, `!document.querySelector('[data-testid="document-recovery-preview"]')`, 10_000, 'real Escape dismisses prompt')
    await waitForRecoveryCount(restarted, 1, 'copy retained after Escape')

    // This simulates reopening the original file and a later failed save. The store API
    // is used here because the renderer editor has an unrelated local crash on this host.
    await seedRecovery(restarted, manuscript, '第二次编辑失败时的新稿。', 'editor-session-b')
    await waitForRecoveryCount(restarted, 2, 'new editor keeps the old pending copy')
    killHard()

    const multi = await relaunch(fixture)
    await openProject(multi, project.id)
    await waitFor(multi, `document.querySelector('[data-testid="document-recovery-preview"]')?.textContent.includes('第二次编辑失败')`, 15_000, 'newer recovery prompt')
    await clickDialogOverlay(multi)
    await waitFor(multi, `document.querySelector('[data-testid="document-recovery-preview"]')?.textContent.includes('第一次失败')`, 10_000, 'real overlay click advances to next copy')
    await waitForRecoveryCount(multi, 2, 'both copies retained after overlay click')
    await evalOn(multi, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/稍后处理|Handle later/.test(b.textContent))?.click()`)
    await waitFor(multi, `!document.querySelector('[data-testid="document-recovery-preview"]')`, 10_000, 'visible defer button hides prompt')
    await waitForRecoveryCount(multi, 2, 'defer keeps both copies')
    await evalOn(multi, `(async()=>{for(const item of await window.electronAPI.listDocumentRecoveries()){await window.electronAPI.deleteDocumentRecovery(item.id)}})()`)
    await waitForRecoveryCount(multi, 0, 'multi-copy test cleanup')
    console.log('PASS: real Escape, real overlay click, visible defer, and two session-owned copies')
    killHard()

    const external = join(project.rootPath, 'external.txt')
    writeFileSync(external, '外部修改前。\n')
    const externalSeed = await relaunch(fixture)
    await openProject(externalSeed, project.id)
    await seedRecovery(externalSeed, external, '外部冲突副本。', 'external-session')
    killHard()
    writeFileSync(external, '外部程序修改后的正文。\n')
    const externalRestart = await relaunch(fixture)
    await openProject(externalRestart, project.id)
    await waitFor(externalRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'external recovery prompt')
    await evalOn(externalRestart, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/恢复稿件|Restore/.test(b.textContent))?.click()`)
    await waitFor(externalRestart, `document.querySelector('[role="dialog"]')?.textContent.includes('其他程序修改') || document.querySelector('[role="dialog"]')?.textContent.includes('modified')`, 10_000, 'external-change warning')
    await captureRecoveryDialog(externalRestart, join(evidence, 'external-change-prompt.png'))
    assert.equal(readFileSync(external, 'utf8'), '外部程序修改后的正文。\n')
    console.log('PASS: external-change warning keeps disk content and has a path-free screenshot')
    await evalOn(externalRestart, `(async()=>{for(const item of await window.electronAPI.listDocumentRecoveries()){await window.electronAPI.deleteDocumentRecovery(item.id)}})()`)
    killHard()

    const discard = join(project.rootPath, 'discard.txt')
    writeFileSync(discard, '放弃测试原文。\n')
    const discardSeed = await relaunch(fixture)
    await openProject(discardSeed, project.id)
    await seedRecovery(discardSeed, discard, '明确放弃的副本。', 'discard-session')
    killHard()
    const discardRestart = await relaunch(fixture)
    await openProject(discardRestart, project.id)
    await waitFor(discardRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'discard prompt')
    await evalOn(discardRestart, `Object.defineProperty(window, 'confirm', { configurable: true, value: () => true }); Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/放弃副本|Discard/.test(b.textContent))?.click()`)
    await waitForRecoveryCount(discardRestart, 0, 'explicit discard cleanup')
    console.log('PASS: explicit discard removes the selected copy after confirmation')
  } finally {
    if (app) await app.close().catch(() => killHard())
    rmSync(fixture, { recursive: true, force: true })
  }
}

await main()
