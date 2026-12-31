import { describe, expect, it } from 'bun:test'
import { annotationSaveFailureDescription } from '../annotation-save-errors'

describe('annotation save error descriptions', () => {
  const translate = (key: string) => `[${key}]`

  for (const [code, key] of [
    ['ANNOTATION_TOO_LARGE', 'toast.annotationTooLong'],
    ['ANNOTATION_LIMIT_REACHED', 'toast.annotationLimitReached'],
    ['ANNOTATION_MESSAGE_NOT_FOUND', 'toast.annotationMessageMissing'],
    ['ANNOTATION_SESSION_NOT_FOUND', 'toast.annotationSessionMissing'],
    ['ANNOTATION_NOT_FOUND', 'toast.annotationMissing'],
    ['ANNOTATION_DUPLICATE_ID', 'toast.annotationDuplicate'],
    ['ANNOTATION_INVALID_PAYLOAD', 'toast.annotationInvalid'],
  ]) {
    it(`maps ${code} without exposing the internal code`, () => {
      expect(annotationSaveFailureDescription(new Error(code), translate)).toBe(`[${key}]`)
      expect(annotationSaveFailureDescription(new Error(code), translate)).not.toContain(code)
    })
  }

  it('hides an unknown annotation code', () => {
    expect(annotationSaveFailureDescription(new Error('ANNOTATION_UNKNOWN'), translate)).toBe('[toast.unknownError]')
  })
})
