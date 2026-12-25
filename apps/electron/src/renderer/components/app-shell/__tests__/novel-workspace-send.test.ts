import { expect, test } from 'bun:test'
import { sendNovelWorkspaceMessage } from '../novel-workspace-send'

test('save failure rejects sending while retaining the draft and attachments with its reason', async () => {
  const payload = {
    message: '请继续写这一章',
    attachments: [{ id: 'attachment-1', name: 'outline.md' }],
  }
  let sent = false
  let savedForSending = false
  let prompt = ''
  const result = await sendNovelWorkspaceMessage({
    sessionId: 'session-1',
    effectiveSessionId: 'session-1',
    novelWorkspaceRoot: '/workspace',
    payload,
    ensureNovelDocumentSaved: async sending => {
      savedForSending = sending
      prompt = '请删除控制字符 U+000C 后再保存。'
      return false
    },
    send: async () => {
      sent = true
      return 'sent'
    },
  })

  expect(result).toBe('rejected')
  expect(savedForSending).toBe(true)
  expect(sent).toBe(false)
  expect(payload.message).toBe('请继续写这一章')
  expect(payload.attachments).toEqual([{ id: 'attachment-1', name: 'outline.md' }])
  expect(prompt).toContain('U+000C')
})
