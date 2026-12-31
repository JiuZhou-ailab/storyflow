import { describe, expect, it, mock } from 'bun:test'
import { handleDocumentRecoveryDialogOpenChange } from '../DocumentRecoveryDialog'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

describe('document recovery dialog dismissal', () => {
  it('keeps the copy when Escape requests a close', () => {
    let dismissed = 0
    handleDocumentRecoveryDialogOpenChange(false, false, () => { dismissed += 1 })
    expect(dismissed).toBe(1)
  })

  it('does not dismiss when the dialog is opened', () => {
    let dismissed = 0
    handleDocumentRecoveryDialogOpenChange(true, false, () => { dismissed += 1 })
    expect(dismissed).toBe(0)
  })

  it('does not dismiss while recovery is in progress', () => {
    let dismissed = 0
    handleDocumentRecoveryDialogOpenChange(false, true, () => { dismissed += 1 })
    expect(dismissed).toBe(0)
  })
})
