export type AnnotationSaveErrorTranslator = (key: string) => string

/** Convert host annotation error codes into actionable, localized user text. */
export function annotationSaveFailureDescription(error: unknown, translate: AnnotationSaveErrorTranslator): string {
  const code = error instanceof Error ? error.message : ''
  if (code.includes('ANNOTATION_TOO_LARGE')) return translate('toast.annotationTooLong')
  if (code.includes('ANNOTATION_LIMIT_REACHED')) return translate('toast.annotationLimitReached')
  if (code.includes('ANNOTATION_MESSAGE_NOT_FOUND')) return translate('toast.annotationMessageMissing')
  if (code.includes('ANNOTATION_SESSION_NOT_FOUND')) return translate('toast.annotationSessionMissing')
  if (code.includes('ANNOTATION_NOT_FOUND')) return translate('toast.annotationMissing')
  if (code.includes('ANNOTATION_DUPLICATE_ID')) return translate('toast.annotationDuplicate')
  if (code.includes('ANNOTATION_INVALID_PAYLOAD')) return translate('toast.annotationInvalid')
  if (code.startsWith('ANNOTATION_')) return translate('toast.unknownError')
  return error instanceof Error ? error.message : translate('toast.unknownError')
}
