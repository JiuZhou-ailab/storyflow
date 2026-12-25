// input: Built Electron app, isolated Project, and a paused loopback model
// output: Queued-message edit, Stop, resend, and attachment-read failure assertions
// pos: Desktop regression check through the composer and real Session Host

import { rendererLanguage } from './renderer-language'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Message } from '@craft-agent/core/types'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { launchApp, evalOn, callOn, waitFor, type LaunchedApp } from '../perf/launch'

const temporaryDir = join(execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(), 'tmp')
mkdirSync(temporaryDir, { recursive: true })
const fixture = mkdtempSync(join(temporaryDir, 'queued-message-edit-'))
const connection = 'queued-edit-fixture'
const activeTurn = Promise.withResolvers<void>()
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII='
let app: LaunchedApp | undefined
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith('/chat/completions')) return new Response(null, { status: 404 })
    await activeTurn.promise
    return new Response(null, { status: 503 })
  },
})

try {
  execFileSync(process.execPath, ['run', 'scripts/perf/generate-fixture.ts', '--out', fixture, '--scale', '0.01'], { stdio: 'pipe' })
  const configPath = join(fixture, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const workspace = config.workspaces[0]
  config.llmConnections = [{
    slug: connection, name: 'Queued edit fixture', providerType: 'pi_compat',
    baseUrl: `http://127.0.0.1:${server.port}/v1`, authType: 'none', models: [connection],
    defaultModel: connection, customEndpoint: { api: 'openai-completions', supportsImages: true }, createdAt: Date.now(),
  }]
  config.defaultLlmConnection = connection
  writeFileSync(configPath, JSON.stringify(config))
  app = await launchApp(fixture)
  const live = app
  const { literal } = await rendererLanguage(live)
  await waitFor(live, `document.querySelector('[data-tutorial="activity-profile"]')`)
  const sessionId = await callOn<string>(live, `async function(workspaceId, connection) {
    await window.electronAPI.switchWorkspace(workspaceId);
    const session = await window.electronAPI.createSession(workspaceId, {
      name: 'Queued edit fixture', permissionMode: 'safe', llmConnection: connection, model: connection,
    });
    const url = new URL(location.href);
    url.search = new URLSearchParams({ workspaceId, ws: workspaceId, route: 'allSessions/session/' + session.id }).toString();
    setTimeout(() => { location.href = url.href; }, 0);
    return session.id;
  }`, [workspace.id, connection])

  const composer = `document.querySelector('[data-tutorial="chat-input"][contenteditable="true"]')`
  const editButtons = `document.querySelectorAll('button[aria-label=${literal('chat.editQueuedMessage')}]')`
  const preview = (name: string) => `(${composer})?.closest('form')?.querySelector('img[alt="${name}"],span[title="${name}"]')`
  const getQueued = async (expectedSize: number) => {
    // The renderer can show the optimistic queue row before the Host commits it.
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const session = await callOn<{ messages: Message[] }>(
        live, `async function(id) { return window.electronAPI.getSessionMessages(id) }`, [sessionId],
      )
      const queued = session.messages.filter(message => message.isQueued)
      if (queued.length === expectedSize) return queued
      await Bun.sleep(50)
    }
    throw new Error(`Expected ${expectedSize} queued messages on the Host`)
  }
  const typeText = async (text: string) => {
    await evalOn(live, `(${composer}).focus()`)
    await live.cdp.send('Input.insertText', { text }, live.sid)
  }
  const send = async () => {
    await evalOn(live, `(${composer}).focus()`)
    for (const type of ['keyDown', 'keyUp']) {
      await live.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, live.sid)
    }
  }
  const dropFiles = async (base64: string, type: string, ...names: string[]) => {
    await callOn(live, `function(base64, type, names) {
      const bytes = Uint8Array.fromBase64(base64);
      const dataTransfer = new DataTransfer();
      for (const name of names) dataTransfer.items.add(new File([bytes], name, { type }));
      (${composer}).dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    }`, [base64, type, names])
    for (const name of names) await waitFor(live, preview(name))
  }
  const dropImages = (...names: string[]) => dropFiles(png, 'image/png', ...names)
  const waitForQueueSize = (size: number) => waitFor(live, `${editButtons}.length === ${size}`)
  const capture = async (name: string) => {
    const directory = process.env.STORYFLOW_QUEUE_SCREENSHOT_DIR
    if (!directory) return
    const { data } = await live.cdp.send('Page.captureScreenshot', { format: 'png' }, live.sid)
    writeFileSync(join(directory, `${name}.png`), Buffer.from(data, 'base64'))
  }

  await waitFor(live, `(${composer}) && !document.querySelector('.z-splash')`)
  await evalOn(live, `Array.from(document.querySelectorAll('[role="dialog"] button')).find(b=>/继续使用|Continue/.test(b.textContent))?.click()`)
  await live.cdp.send('Page.bringToFront', {}, live.sid)
  await typeText('保持本轮执行中')
  await send()

  await dropImages('image-only.png')
  await send()
  await waitForQueueSize(1)
  const [original] = await getQueued(1)
  assert.equal(original?.content, '')
  assert.equal(original.attachments?.[0]?.name, 'image-only.png')
  await evalOn(live, `${editButtons}[0].click()`)
  await waitFor(live, `${preview('image-only.png')} && ${editButtons}.length === 0`, 5_000, 'Attachment-only edit restores the image')
  assert.equal(await evalOn(live, `(${composer}).textContent`), '')
  await send()
  await waitForQueueSize(1)
  const [resent] = await getQueued(1)
  assert.notEqual(resent?.id, original.id)
  assert.equal(resent.attachments?.[0]?.name, 'image-only.png')
  assert.equal(readFileSync(resent.attachments![0]!.storedPath).toString('base64'), png)
  console.log('PASS: attachment-only edit restores and resends the original image bytes')

  await typeText('正文与附件')
  await dropImages('with-text.png')
  await send()
  await waitForQueueSize(2)
  const queuedBeforeEdit = await getQueued(2)
  const keepDraft = `Array.from(document.querySelectorAll('[role="dialog"] button')).find(button => button.textContent === ${literal('chat.keepDraft')})`
  const replaceDraft = `Array.from(document.querySelectorAll('[role="dialog"] button')).find(button => button.textContent === ${literal('chat.replaceDraft')})`
  const openDraftConfirmation = async () => {
    await evalOn(live, `${editButtons}[1].click()`)
    await waitFor(live, `(${keepDraft})?.closest('[role="dialog"]')?.dataset.state === 'open'`)
  }
  const waitForDraftConfirmationClosed = () => waitFor(live, `!(${keepDraft})`)
  const clearDraftText = async () => {
    await evalOn(live, `(${composer}).focus(); window.getSelection().selectAllChildren(${composer})`)
    for (const type of ['keyDown', 'keyUp']) {
      await live.cdp.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, live.sid)
    }
    await waitFor(live, `(${composer}).textContent === ''`)
  }
  const removeDraftImage = async (name: string) => {
    await evalOn(live, `(() => {
      const remove = (${preview(name)}).parentElement.parentElement.querySelector('button');
      remove.addEventListener('click', event => event.preventDefault(), { once: true });
      remove.click();
    })()`)
    await waitFor(live, `!(${preview(name)})`)
  }

  // Hold a request at the preload transport, then send it to the real Host.
  const contexts: Array<{ id: number; name: string }> = []
  live.cdp.on('Runtime.executionContextCreated', event => contexts.push(event.context))
  await live.cdp.send('Runtime.disable', {}, live.sid)
  await live.cdp.send('Runtime.enable', {}, live.sid)
  const preload = contexts.find(context => context.name === 'Electron Isolated Context')
  assert.ok(preload)
  const transport = async (expression: string) => {
    const { exceptionDetails, result } = await live.cdp.send('Runtime.evaluate', {
      contextId: preload.id, expression, returnByValue: true,
    }, live.sid)
    assert.equal(exceptionDetails, undefined)
    return result.value
  }
  await transport(`(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function(data) {
      const request = JSON.parse(data);
      const held = globalThis.queuedEditHeldRequest;
      if (request.type === 'request' && request.channel === held?.channel &&
          (!held.command || request.args?.[1]?.type === held.command) &&
          (!held.path || request.args?.[0] === held.path)) {
        globalThis.queuedEditHeldRequest = null;
        const socket = this;
        globalThis.queuedEditRelease = () => send.call(socket, data);
        return;
      }
      return send.call(this, data);
    };
  })()`)
  const withHeldRequest = async (
    request: { channel: string; command?: string; path?: string },
    act: () => Promise<unknown>,
    whileWaiting: () => Promise<void>,
  ) => {
    await transport(`globalThis.queuedEditHeldRequest = ${JSON.stringify(request)}`)
    try {
      await act()
      const deadline = Date.now() + 5_000
      while (!await transport('Boolean(globalThis.queuedEditRelease)')) {
        if (Date.now() >= deadline) throw new Error(`Host request did not reach the hold for ${request.channel}`)
        await Bun.sleep(20)
      }
      await whileWaiting()
    } finally {
      await transport('globalThis.queuedEditRelease?.(); globalThis.queuedEditRelease = null; globalThis.queuedEditHeldRequest = null')
    }
  }

  const editDuringAttachmentRead = async (enterDraft: () => Promise<void>) => {
    const attachment = queuedBeforeEdit[1]!.attachments![0]!
    const path = attachment.representations?.find(item => item.kind === 'original')?.path ?? attachment.storedPath
    await withHeldRequest({ channel: RPC_CHANNELS.file.READ_BINARY, path }, () => evalOn(live, `${editButtons}[1].click()`), async () => {
      assert.equal(await evalOn(live, `(${composer}).textContent`), '')
      assert.deepEqual(await getQueued(2), queuedBeforeEdit)
      await enterDraft()
    })
    await waitFor(live, `(${keepDraft})?.closest('[role="dialog"]')?.dataset.state === 'open' || ${editButtons}.length === 1`)
  }

  await editDuringAttachmentRead(async () => {
    await typeText('读取附件时输入的草稿')
    await dropImages('during-read.png')
  })
  if (process.env.STORYFLOW_QUEUE_SCREENSHOT_DIR) {
    await Bun.sleep(250)
    await capture('queued-edit-during-read')
  }
  assert.equal(await evalOn(live, `Boolean(${keepDraft})`), true, 'Draft entered during the Host read must prompt before queue removal')
  assert.deepEqual(await getQueued(2), queuedBeforeEdit)
  await evalOn(live, `(${keepDraft}).click()`)
  await waitForDraftConfirmationClosed()
  assert.equal(await evalOn(live, `(${composer}).textContent === '读取附件时输入的草稿' && Boolean(${preview('during-read.png')})`), true)
  assert.deepEqual(await getQueued(2), queuedBeforeEdit)
  console.log('PASS: keeping a draft created during attachment read preserves its text, attachment and queue')

  await clearDraftText()
  await removeDraftImage('during-read.png')

  await typeText('仅正文的草稿')
  await openDraftConfirmation()
  for (const type of ['keyDown', 'keyUp']) {
    await live.cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, live.sid)
  }
  await waitForDraftConfirmationClosed()
  assert.equal(await evalOn(live, `(${composer}).textContent`), '仅正文的草稿')
  assert.deepEqual(await getQueued(2), queuedBeforeEdit)
  console.log('PASS: a text-only draft prompts before editing and Escape preserves it')

  await clearDraftText()
  await dropImages('draft.png')
  await openDraftConfirmation()
  assert.equal(await evalOn(live, `document.activeElement === (${keepDraft})`), true)
  await evalOn(live, `(${keepDraft}).click()`)
  await waitForDraftConfirmationClosed()
  assert.equal(await evalOn(live, `Boolean(${preview('draft.png')}) && (${composer}).textContent === ''`), true)
  assert.deepEqual(await getQueued(2), queuedBeforeEdit)
  console.log('PASS: an attachment-only draft prompts before editing and can be kept')

  await typeText('下一条草稿')
  await openDraftConfirmation()
  await waitFor(live, `(${composer}).textContent === '下一条草稿' && Boolean(${preview('draft.png')})`)
  if (process.env.STORYFLOW_QUEUE_SCREENSHOT_DIR) {
    await Bun.sleep(250) // Let the dialog finish its entrance animation before capture.
    await capture('queued-edit-confirmation')
  }
  await evalOn(live, `(${keepDraft}).click()`)
  await waitForDraftConfirmationClosed()
  await waitFor(live, `document.activeElement === ${editButtons}[1]`)
  assert.equal(await evalOn(live, `(${composer}).textContent === '下一条草稿' && Boolean(${preview('draft.png')})`), true)
  assert.deepEqual(await getQueued(2), queuedBeforeEdit)
  console.log('PASS: keeping a draft preserves its text, attachment and queue, and returns focus to Edit')

  await clearDraftText()
  await removeDraftImage('draft.png')
  await editDuringAttachmentRead(() => dropImages('draft.png'))
  assert.equal(await evalOn(live, `Boolean(${keepDraft})`), true, 'Attachment-only draft added during the Host read must prompt')
  await withHeldRequest({ channel: RPC_CHANNELS.sessions.COMMAND, command: 'removeQueuedMessage' }, () => evalOn(live, `(${replaceDraft}).click()`), async () => {
    assert.equal(await evalOn(live, `Boolean(${composer})`), false, 'The composer must be locked until the Host acknowledges removal')
    assert.deepEqual(await getQueued(2), queuedBeforeEdit)
  })
  await waitFor(live, `${preview('with-text.png')} && (${composer}).textContent === '正文与附件' && ${editButtons}.length === 1`)
  assert.equal(await evalOn(live, `Boolean(${preview('draft.png')})`), false)
  console.log('PASS: replacing an attachment-only draft added during the read restores the queued text and attachment')

  await dropImages('missing.png')
  await send()
  await waitForQueueSize(2)
  const missing = (await getQueued(2))[1]!
  assert.deepEqual(missing.attachments?.map(attachment => attachment.name), ['with-text.png', 'missing.png'])
  const corruptedPath = missing.attachments![0]!.storedPath
  const originalBytes = readFileSync(corruptedPath)
  const corruptedBytes = Buffer.from(originalBytes)
  corruptedBytes[0] ^= 0xff
  const waitForAttachmentError = (name: string) => waitFor(live, `Array.from(document.querySelectorAll('[data-sonner-toast][data-type="error"]')).some(toast => toast.textContent.includes(${JSON.stringify(name)}))`)
  writeFileSync(corruptedPath, corruptedBytes)
  await evalOn(live, `${editButtons}[1].click()`)
  await waitForAttachmentError('with-text.png')
  assert.deepEqual((await getQueued(2))[1], missing)
  writeFileSync(corruptedPath, originalBytes)
  console.log('PASS: a same-size modification fails the original checksum and keeps the queued message')

  unlinkSync(missing.attachments![1]!.storedPath)
  await evalOn(live, `${editButtons}[1].click()`)
  await waitForAttachmentError('missing.png')
  await waitForQueueSize(2)
  assert.deepEqual((await getQueued(2))[1], missing)
  assert.equal(await evalOn(live, `(${composer}).textContent === '' && !${preview('with-text.png')} && !${preview('missing.png')}`), true)
  console.log('PASS: one missing original keeps the whole queued message and leaves the composer untouched')

  for (const message of await getQueued(2)) {
    await callOn(live, `function(id, messageId) {
      return window.electronAPI.sessionCommand(id, { type: 'removeQueuedMessage', messageId })
    }`, [sessionId, message.id])
  }
  await waitForQueueSize(0)

  const stopButton = `document.querySelector('button[aria-label=${literal('chat.stopResponse')}]')`
  const stop = async () => {
    await waitFor(live, stopButton)
    await evalOn(live, `(${stopButton}).click()`)
    await waitFor(live, `!${stopButton}`)
  }
  const stopWithDraft = async () => {
    await evalOn(live, `(${composer}).focus()`)
    for (let press = 0; press < 2; press++) {
      for (const type of ['keyDown', 'keyUp']) {
        await live.cdp.send('Input.dispatchKeyEvent', {
          type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
        }, live.sid)
      }
    }
  }
  const waitForHostIdle = async () => {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const processing = await callOn<boolean>(live, `async function(id) {
        const session = await window.electronAPI.getSessionMessages(id)
        return session.isProcessing
      }`, [sessionId])
      if (!processing) return
      await Bun.sleep(50)
    }
    throw new Error('Expected Stop to finish on the Host')
  }
  // A small valid PDF for the same file-only path described in #190.
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = pdf.length
  pdf += 'xref\n0 4\n0000000000 65535 f \n'
  pdf += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  pdf += `trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n${xref}\n%%EOF\n`

  await dropFiles(Buffer.from(pdf).toString('base64'), 'application/pdf', 'attachment-only.pdf')
  await send()
  const [queuedPdf] = await getQueued(1)
  assert.equal(queuedPdf?.content, '')
  assert.equal(queuedPdf?.attachments?.[0]?.name, 'attachment-only.pdf')
  await stop()
  try {
    await waitFor(live, preview('attachment-only.pdf'), 5_000, 'Stop restores an attachment-only PDF')
  } finally {
    await capture('attachment-only')
  }
  assert.equal(await evalOn(live, `(${composer}).textContent`), '')
  await getQueued(0)
  await waitForHostIdle()
  await send()
  await waitFor(live, stopButton)
  const resentPdf = await callOn<Message | undefined>(live, `async function(id) {
    const session = await window.electronAPI.getSessionMessages(id)
    return session.messages.findLast(message => message.role === 'user')
  }`, [sessionId])
  assert.notEqual(resentPdf?.id, queuedPdf.id)
  assert.equal(resentPdf?.attachments?.[0]?.name, 'attachment-only.pdf')
  assert.equal(readFileSync(resentPdf.attachments![0]!.storedPath, 'utf8'), pdf)
  console.log('PASS: Stop restores an attachment-only PDF and resends identical bytes')

  await typeText('第一条排队正文')
  await dropImages('first-queued.png')
  await send()
  await typeText('第二条排队正文')
  await dropImages('second-queued.png')
  await send()
  await getQueued(2)
  await typeText('现有草稿')
  await dropImages('draft.png')
  await stopWithDraft()
  await waitFor(live, `${preview('first-queued.png')} && ${preview('second-queued.png')}`)
  assert.equal(await evalOn(live, `(${composer}).innerText.trim().replace(/\\n+/g, '|')`),
    '现有草稿|第一条排队正文|第二条排队正文')
  assert.deepEqual(await evalOn(live, `Array.from((${composer}).closest('form').querySelectorAll('img[alt$=".png"]'), img => img.alt)`),
    ['draft.png', 'first-queued.png', 'second-queued.png'])
  await getQueued(0)
  await waitForHostIdle()
  await capture('multiple-and-draft')
  console.log('PASS: Stop appends both queued messages and attachments after the existing draft')

  await send()
  await waitFor(live, stopButton)
  await typeText('可重试的排队正文')
  await dropImages('stop-missing.png')
  await send()
  const [failed] = await getQueued(1)
  const failedPath = failed!.attachments![0]!.storedPath
  unlinkSync(failedPath)
  await typeText('保留现有草稿')
  await stopWithDraft()
  await waitForAttachmentError('stop-missing.png')
  const [retained] = await getQueued(1)
  assert.equal(retained?.id, failed?.id)
  assert.equal(retained?.isStoppedQueue, true)
  assert.equal(retained?.content, '可重试的排队正文')
  assert.deepEqual(retained?.attachments, failed?.attachments)
  await waitForHostIdle()
  const retryButton = `document.querySelector('button[aria-label=${literal('chat.restoreToInput')}]')`
  await waitFor(live, retryButton)
  assert.equal(await evalOn(live, `(${composer}).textContent`), '保留现有草稿')
  await capture('read-failure')
  writeFileSync(failedPath, Buffer.from(png, 'base64'))
  await evalOn(live, `(${retryButton}).click()`)
  await waitFor(live, `${preview('stop-missing.png')} && !${retryButton}`)
  assert.equal(await evalOn(live, `(${composer}).innerText.trim().replace(/\\n+/g, '|')`),
    '保留现有草稿|可重试的排队正文')
  await getQueued(0)
  console.log('PASS: Stop reports a missing original, retains the unsent message, and retries into the existing draft')
} catch (error) {
  console.error(app?.processLines.slice(-20).join('\n'))
  throw error
} finally {
  activeTurn.resolve()
  await app?.close()
  server.stop(true)
  rmSync(fixture, { recursive: true, force: true })
}
