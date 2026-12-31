// input: Built Electron app, an isolated project fixture, and a retained Electron profile
// output: Real failed-save recovery acceptance with no synthetic recovery injection
// pos: Issue #714 desktop acceptance, including crash/restart and file-permission failures

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { launchApp, evalOn, waitFor, type LaunchedApp } from './perf/launch'

const root = resolve(import.meta.dirname, '..')
const gitTmp = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'tmp'], { cwd: root, encoding: 'utf8' }).trim()
const fixture = join(gitTmp, 'issue-714-e2e-fixture')
const evidence = process.env.CRAFT_E2E_EVIDENCE_DIR ?? join(gitTmp, 'issue-714')
const profile = join(fixture, 'electron-profile')
let app: LaunchedApp | undefined

async function killHard(): Promise<void> {
  if (!app) return
  const process = app.proc
  const exited = process.exitCode !== null || process.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>(resolve => process.once('exit', () => resolve()))
  if (process.exitCode === null && process.signalCode === null) process.kill('SIGKILL')
  app.cdp.close()
  app = undefined
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5_000))])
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

async function openFile(live: LaunchedApp, name: string): Promise<void> {
  const row = `Array.from(document.querySelectorAll('[role="treeitem"]')).find(e=>e.textContent?.includes(${JSON.stringify(name)}))`
  await waitFor(live, row, 10_000, `file row ${name}`)
  await evalOn(live, `${row}.click()`)
  await waitFor(live, `document.querySelector('[data-testid="text-document"]')`, 10_000, `document ${name}`)
}

async function waitEditor(live: LaunchedApp, text: string): Promise<void> {
  await waitFor(live, `document.querySelector('[data-testid="text-document"] .tiptap-editor--manuscript .ProseMirror')?.textContent?.includes(${JSON.stringify(text)})`, 10_000, `editor content ${text}`)
}

async function appendEditor(live: LaunchedApp, text: string): Promise<void> {
  await evalOn(live, `(() => {
    const editor = document.querySelector('[data-testid="text-document"] .tiptap-editor--manuscript .ProseMirror')
    if (!editor) throw new Error('Markdown editor is not mounted')
    editor.focus()
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    selection?.removeAllRanges()
    selection?.addRange(range)
  })()`)
  await live.cdp.send('Input.insertText', { text }, live.sid)
}

async function appendSource(live: LaunchedApp, text: string): Promise<'source' | 'writing'> {
  const opened = await evalOn<boolean>(live, `(() => {
    const documentView = document.querySelector('[data-testid="text-document"]')
    if (documentView?.querySelector('[data-testid="text-source"]')) return true
    const sourceButton = Array.from(documentView?.querySelectorAll('button,[role="radio"]') ?? []).find(element => /原文|Source|Original/.test(element.textContent ?? ''))
    if (!sourceButton) return false
    sourceButton.click()
    return true
  })()`)
  if (!opened) throw new Error(`Source view toggle is not available: ${await evalOn(live, `Array.from(document.querySelectorAll('[data-testid="text-document"] button,[data-testid="text-document"] [role="radio"]')).map(element => element.textContent).join('|')`)}`)
  await waitFor(live, `document.querySelector('[data-testid="text-source"]')`, 10_000, 'source editor')
  await evalOn(live, `(() => { const source = document.querySelector('[data-testid="text-source"]'); source.focus(); source.setSelectionRange(source.value.length, source.value.length) })()`)
  await live.cdp.send('Input.insertText', { text }, live.sid)
  await new Promise(resolve => setTimeout(resolve, 250))
  if (await evalOn<boolean>(live, `document.querySelector('[data-testid="text-source"]')?.value.includes(${JSON.stringify(text)})`)) return 'source'
  await evalOn(live, `Array.from(document.querySelectorAll('[data-testid="text-document"] button,[data-testid="text-document"] [role="radio"]')).find(element => /写作|Write/.test(element.textContent ?? ''))?.click()`)
  await waitFor(live, `document.querySelector('[data-testid="text-document"] .tiptap-editor--manuscript .ProseMirror')`, 10_000, 'writing editor fallback')
  await appendEditor(live, text)
  return 'writing'
}

async function saveEditor(live: LaunchedApp): Promise<void> {
  await evalOn(live, `document.querySelector('[data-testid="text-source"]')?.focus() ?? document.querySelector('[data-testid="text-document"] .ProseMirror')?.focus()`)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 's', code: 'KeyS', modifiers: 4, windowsVirtualKeyCode: 83 }, live.sid)
  await live.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 's', code: 'KeyS', modifiers: 4, windowsVirtualKeyCode: 83 }, live.sid)
}

async function waitDiskIncludes(path: string, ...parts: string[]): Promise<string> {
  const deadline = Date.now() + 10_000
  while (true) {
    try {
      const content = readFileSync(path, 'utf8')
      if (parts.every(part => content.includes(part))) return content
      if (Date.now() > deadline) throw new Error(`disk content did not include ${JSON.stringify(parts)}. Actual: ${JSON.stringify(content)}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (Date.now() > deadline) throw new Error(`disk file did not reappear with ${JSON.stringify(parts)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

async function waitForRecoveryCount(live: LaunchedApp, count: number, label: string): Promise<void> {
  await waitFor(live, `(async()=> (await window.electronAPI.listDocumentRecoveries()).length===${count})()`, 10_000, label)
}

async function recoveryContents(live: LaunchedApp): Promise<string[]> {
  return evalOn<string[]>(live, `(async()=> (await window.electronAPI.listDocumentRecoveries()).map(item=>item.content))()`)
}

async function waitForRecoveryContent(live: LaunchedApp, ...parts: string[]): Promise<string[]> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const contents = await recoveryContents(live)
    if (parts.every(part => contents.some(content => content.includes(part)))) return contents
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`recovery contents did not include ${JSON.stringify(parts)}`)
}

async function failSaveWithRealEditor(live: LaunchedApp, projectRoot: string, fileName: string, original: string, draft: string): Promise<void> {
  await openFile(live, fileName)
  await waitEditor(live, original.split('\n').filter(Boolean).at(-1)!)
  const editView = await appendSource(live, draft)
  await waitFor(live, editView === 'source'
    ? `document.querySelector('[data-testid="text-source"]')?.value.includes(${JSON.stringify(draft)})`
    : `document.querySelector('[data-testid="text-document"] .tiptap-editor--manuscript .ProseMirror')?.textContent.includes(${JSON.stringify(draft)})`, 10_000, `input for ${fileName}`)
  await waitFor(live, `/未保存|Unsaved|unsaved/.test(document.querySelector('[data-testid="text-document"] [role="status"]')?.textContent ?? '')`, 10_000, `dirty state for ${fileName}`)
  await new Promise(resolve => setTimeout(resolve, 350))
  // The file was read while writable. Removing directory write permission makes the
  // atomic temp-file creation fail while the editor remains editable.
  chmodSync(projectRoot, 0o555)
  let contents: string[] = []
  try {
    await saveEditor(live)
    contents = await waitForRecoveryContent(live, draft)
    await waitFor(live, `document.querySelector('[data-testid="text-document"] [role="alert"]')`, 10_000, `save failure alert for ${fileName}`)
  } finally {
    chmodSync(projectRoot, 0o755)
  }
  assert.equal(readFileSync(join(projectRoot, fileName), 'utf8'), original)
  assert.ok(contents.some(content => content.includes(draft)), `recovery copy did not contain ${draft}`)
}

async function clickRecoveryButton(live: LaunchedApp, pattern: RegExp): Promise<void> {
  const source = pattern.source
  const flags = pattern.flags
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>new RegExp(${JSON.stringify(source)}, ${JSON.stringify(flags)}).test(b.textContent ?? ''))?.click()`)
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
    const projectRoot = project.rootPath as string

    // Real failed save, hard termination, restart, restore, more real input, and a successful save.
    const complete = join(projectRoot, 'complete.md')
    const completeOriginal = '# 完整恢复\n\n原始内容。\n'
    const completeDraft = '第一次真实失败。'
    writeFileSync(complete, completeOriginal)
    const first = await relaunch(fixture)
    await openProject(first, project.id)
    await failSaveWithRealEditor(first, projectRoot, 'complete.md', completeOriginal, completeDraft)
    await killHard()
    const restarted = await relaunch(fixture)
    await openProject(restarted, project.id)
    await waitFor(restarted, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'recovery prompt after forced termination')
    await captureRecoveryDialog(restarted, join(evidence, 'recovery-prompt.png'))
    await clickRecoveryButton(restarted, /恢复稿件|Restore manuscript/)
    await waitEditor(restarted, completeDraft)
    await appendEditor(restarted, '继续输入并成功保存。')
    await waitDiskIncludes(complete, completeDraft, '继续输入并成功保存。')
    await waitForRecoveryCount(restarted, 0, 'successful recovered save removes its copy')
    console.log('PASS: real input, failed save, SIGKILL, restart, restore, continued input, and successful save')
    await killHard()

    // Kill while restore is in flight. The physical copy must survive the interruption.
    const interrupted = join(projectRoot, 'interrupted.md')
    const interruptedOriginal = '# 中断恢复\n\n原始内容。\n'
    writeFileSync(interrupted, interruptedOriginal)
    const interruptedSeed = await relaunch(fixture)
    await openProject(interruptedSeed, project.id)
    await failSaveWithRealEditor(interruptedSeed, projectRoot, 'interrupted.md', interruptedOriginal, '恢复途中失败稿。')
    await killHard()
    const interruptedRestart = await relaunch(fixture)
    await openProject(interruptedRestart, project.id)
    await waitFor(interruptedRestart, `document.querySelector('[data-testid="document-recovery-preview"]')?.textContent.includes('恢复途中失败稿')`, 15_000, 'interrupted recovery prompt')
    await clickRecoveryButton(interruptedRestart, /恢复稿件|Restore manuscript/)
    await killHard()
    const interruptedAgain = await relaunch(fixture)
    await openProject(interruptedAgain, project.id)
    await waitFor(interruptedAgain, `document.querySelector('[data-testid="document-recovery-preview"]')?.textContent.includes('恢复途中失败稿')`, 15_000, 'copy after interruption during restore')
    await clickRecoveryButton(interruptedAgain, /恢复稿件|Restore manuscript/)
    await waitEditor(interruptedAgain, '恢复途中失败稿')
    await appendEditor(interruptedAgain, '恢复完成。')
    await waitDiskIncludes(interrupted, '恢复途中失败稿。', '恢复完成。')
    await waitForRecoveryCount(interruptedAgain, 0, 'interrupted copy eventually saved')
    console.log('PASS: forced termination during restore retains the copy')
    await killHard()

    // Real old-copy preservation. Defer the first prompt, edit the original, fail again, restart, and inspect both.
    const twoSessions = join(projectRoot, 'two-sessions.md')
    const twoOriginal = '# 两次编辑\n\n原始内容。\n'
    writeFileSync(twoSessions, twoOriginal)
    const firstSession = await relaunch(fixture)
    await openProject(firstSession, project.id)
    await failSaveWithRealEditor(firstSession, projectRoot, 'two-sessions.md', twoOriginal, '旧稿不会被覆盖。')
    await killHard()
    const deferred = await relaunch(fixture)
    await openProject(deferred, project.id)
    await waitFor(deferred, `document.querySelector('[data-testid="document-recovery-preview"]')?.textContent.includes('旧稿不会被覆盖')`, 15_000, 'old copy prompt')
    await pressEscape(deferred)
    if (await evalOn<boolean>(deferred, `Boolean(document.querySelector('[data-testid="document-recovery-preview"]'))`)) await clickRecoveryButton(deferred, /稍后处理|Handle later/)
    await waitFor(deferred, `!document.querySelector('[data-testid="document-recovery-preview"]')`, 10_000, 'real Escape defers old copy')
    await waitForRecoveryCount(deferred, 1, 'old copy retained after Escape')
    await openFile(deferred, 'two-sessions.md')
    if (await evalOn<boolean>(deferred, `Boolean(document.querySelector('[data-testid="document-recovery-preview"]'))`)) {
      await clickRecoveryButton(deferred, /稍后处理|Handle later/)
      await waitFor(deferred, `!document.querySelector('[data-testid="document-recovery-preview"]')`, 10_000, 'deferred copy stays out of the way while editing')
    }
    await waitEditor(deferred, '原始内容')
    const secondEditView = await appendSource(deferred, '新的编辑过程。')
    await waitFor(deferred, secondEditView === 'source'
      ? `document.querySelector('[data-testid="text-source"]')?.value.includes('新的编辑过程')`
      : `document.querySelector('[data-testid="text-document"] .tiptap-editor--manuscript .ProseMirror')?.textContent.includes('新的编辑过程')`, 10_000, 'second editor input')
    await waitFor(deferred, `/未保存|Unsaved|unsaved/.test(document.querySelector('[data-testid="text-document"] [role="status"]')?.textContent ?? '')`, 10_000, 'dirty state for second edit')
    chmodSync(projectRoot, 0o555)
    try {
      await saveEditor(deferred)
      await waitForRecoveryContent(deferred, '旧稿不会被覆盖', '新的编辑过程')
    } finally {
      chmodSync(projectRoot, 0o755)
    }
    await killHard()
    const twoRestart = await relaunch(fixture)
    await openProject(twoRestart, project.id)
    await waitFor(twoRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'both pending copies after restart')
    const restartContents = await recoveryContents(twoRestart)
    assert.ok(restartContents.some(content => content.includes('旧稿不会被覆盖')))
    assert.ok(restartContents.some(content => content.includes('新的编辑过程')))
    await clickDialogOverlay(twoRestart)
    await waitFor(twoRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 10_000, 'overlay advances between both copies')
    await waitForRecoveryCount(twoRestart, 2, 'overlay keeps both copies')
    await evalOn(twoRestart, `window.confirm = () => true`)
    await clickRecoveryButton(twoRestart, /放弃副本|Discard copy/)
    await waitForRecoveryCount(twoRestart, 1, 'discard removes only selected copy')
    await clickRecoveryButton(twoRestart, /放弃副本|Discard copy/)
    await waitForRecoveryCount(twoRestart, 0, 'discard removes the remaining copy')
    console.log('PASS: real Escape, second failed edit, restart, and both session-owned copies retained')
    await killHard()

    // External modification keeps disk bytes untouched through explicit recovery loading.
    const external = join(projectRoot, 'external.md')
    const externalOriginal = '# 外部修改\n\n原始内容。\n'
    writeFileSync(external, externalOriginal)
    const externalSeed = await relaunch(fixture)
    await openProject(externalSeed, project.id)
    await failSaveWithRealEditor(externalSeed, projectRoot, 'external.md', externalOriginal, '外部冲突副本。')
    await killHard()
    writeFileSync(external, '# 外部程序修改后的正文。\n')
    const externalRestart = await relaunch(fixture)
    await openProject(externalRestart, project.id)
    await waitFor(externalRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'external recovery prompt')
    await clickRecoveryButton(externalRestart, /恢复稿件|Restore manuscript/)
    await waitFor(externalRestart, `document.querySelector('[role="dialog"]')?.textContent.includes('其他程序修改') || document.querySelector('[role="dialog"]')?.textContent.includes('modified')`, 10_000, 'external-change warning')
    await captureRecoveryDialog(externalRestart, join(evidence, 'external-change-prompt.png'))
    assert.equal(readFileSync(external, 'utf8'), '# 外部程序修改后的正文。\n')
    await clickRecoveryButton(externalRestart, /载入副本并保留外部修改|Load copy and keep external changes/)
    await waitEditor(externalRestart, '外部冲突副本')
    await new Promise(resolve => setTimeout(resolve, 1_500))
    assert.equal(readFileSync(external, 'utf8'), '# 外部程序修改后的正文。\n')
    console.log('PASS: external-change recovery loads the copy without overwriting disk')
    await evalOn(externalRestart, `(async()=>{for(const item of await window.electronAPI.listDocumentRecoveries()){await window.electronAPI.deleteDocumentRecovery(item.id)}})()`)
    await killHard()

    // Deleted original requires a visible confirmation before loading or recreating the file.
    const deleted = join(projectRoot, 'deleted.md')
    const deletedOriginal = '# 删除原文件\n\n原始内容。\n'
    writeFileSync(deleted, deletedOriginal)
    const deletedSeed = await relaunch(fixture)
    await openProject(deletedSeed, project.id)
    await failSaveWithRealEditor(deletedSeed, projectRoot, 'deleted.md', deletedOriginal, '原文件删除后仍可恢复。')
    await killHard()
    rmSync(deleted)
    const deletedRestart = await relaunch(fixture)
    await openProject(deletedRestart, project.id)
    await waitFor(deletedRestart, `document.querySelector('[data-testid="document-recovery-preview"]')`, 15_000, 'deleted-original prompt')
    await clickRecoveryButton(deletedRestart, /恢复稿件|Restore manuscript/)
    await waitFor(deletedRestart, `document.querySelector('[role="dialog"]')?.textContent.includes('原文件已删除') || document.querySelector('[role="dialog"]')?.textContent.includes('original file was deleted')`, 10_000, 'deleted-original confirmation')
    assert.equal(existsSync(deleted), false)
    await clickRecoveryButton(deletedRestart, /载入恢复副本|Load recovery copy/)
    await waitEditor(deletedRestart, '原文件删除后仍可恢复')
    await appendEditor(deletedRestart, '重建并保存。')
    await waitDiskIncludes(deleted, '原文件删除后仍可恢复。', '重建并保存。')
    await waitForRecoveryCount(deletedRestart, 0, 'deleted-original recovery saved after confirmation')
    console.log('PASS: deleted original is confirmed before recovery load')
    await killHard()
  } finally {
    if (app) await app.close().catch(() => killHard())
    rmSync(fixture, { recursive: true, force: true })
  }
}

await main()
