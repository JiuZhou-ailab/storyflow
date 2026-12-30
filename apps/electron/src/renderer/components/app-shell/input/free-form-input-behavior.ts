// input: Composer state, browser input metadata, and dropped file-system entries
// output: Pure input decisions plus flattened files with stable relative paths
// pos: Keeps IME-sensitive chat input behavior testable without rendering the composer

import type { FileAttachment } from '../../../../shared/types'
import type { ModelPricing } from '@craft-agent/shared/billing'
import { isSensitiveFilePath } from '@craft-agent/shared/utils/file-safety'

export const MAX_DROPPED_ATTACHMENT_FILES = 100
export const MAX_DROPPED_ATTACHMENT_BYTES = 200 * 1024 * 1024

// The shared reader imports Node fs. The boundary test checks parity with MAX_ATTACHMENT_BYTES.
export const MAX_ATTACHMENT_MIB = 20
export const MAX_ATTACHMENT_BYTES = MAX_ATTACHMENT_MIB * 1024 * 1024

export function oversizedAttachmentNames(
  files: readonly Pick<File, 'name' | 'size'>[],
  names?: readonly string[],
): string[] {
  return files.flatMap((file, index) => file.size > MAX_ATTACHMENT_BYTES ? [names?.[index] ?? file.name] : [])
}

export type AttachmentBatchLimitError = 'too_many_files' | 'total_size_exceeded'

export interface InputCompositionMeta {
  isComposing?: boolean
  nativeIsComposing?: boolean
  inputType?: string
}

export interface AutoCapitalisationOptions {
  enabled: boolean
  isCompositionInput: boolean
}

export interface AutoCapitalisationResult {
  text: string
  cursor: number
}

export type PrimaryInputAction = 'send' | 'stop'

export interface ModelMenuOption {
  id: string
  name: string
  series: string
  description?: string
  descriptionKey?: string
  pricing?: ModelPricing
  contextWindow?: number
  maxOutputTokens?: number
}

export interface ModelNameParts {
  family: string
  version: string
}

/** Split a display name into family and version when the series is its prefix. */
export function splitModelName(series: string, name: string): ModelNameParts {
  const family = series.trim()
  const full = name.trim()
  if (!family || !full) return { family: family || full, version: full }
  const head = full.slice(0, family.length)
  if (head.toLowerCase() !== family.toLowerCase()) return { family: family || full, version: full }
  const version = full.slice(family.length).replace(/^[-\s·]+/, '')
  if (!version) return { family: full, version: full }
  return { family: head, version }
}

export interface ModelMenuSeries {
  name: string
  models: ModelMenuOption[]
}

export interface DroppedFile {
  file: File
  relativePath: string
}

export interface DroppedFileCollection {
  files: DroppedFile[]
  skippedSensitiveFiles: number
  skippedPaths: string[]
  failedPaths: string[]
  emptyDirectories: string[]
}

interface DroppedDataTransferItem {
  kind: string
  webkitGetAsEntry?: () => FileSystemEntry | null
  getAsFile?: () => File | null
}

interface DroppedDataTransfer {
  items: ArrayLike<DroppedDataTransferItem>
  files: ArrayLike<File>
}

export function groupModelMenuOptions(models: readonly ModelMenuOption[]): ModelMenuSeries[] {
  const groups = new Map<string, ModelMenuOption[]>()

  for (const model of models) {
    const series = model.series.trim() || model.name
    const group = groups.get(series)
    if (group) {
      group.push(model)
    } else {
      groups.set(series, [model])
    }
  }

  return Array.from(groups, ([name, groupedModels]) => ({ name, models: groupedModels }))
}

export async function readAttachmentBatch<TFile>(
  files: readonly TFile[],
  readAttachment: (file: TFile, index: number) => Promise<FileAttachment | null>,
  maxConcurrent = 2,
): Promise<FileAttachment[]> {
  if (files.length === 0) return []

  const attachments: Array<FileAttachment | null> = new Array(files.length).fill(null)
  const workerCount = Math.max(1, Math.min(files.length, Math.floor(maxConcurrent)))
  let nextIndex = 0

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < files.length) {
      const index = nextIndex++
      attachments[index] = await readAttachment(files[index] as TFile, index)
    }
  }))

  return attachments.filter((attachment): attachment is FileAttachment => attachment !== null)
}

function addDroppedFile(result: DroppedFileCollection, file: File, relativePath: string) {
  const limitError = getAttachmentBatchLimitError([...result.files.map(item => item.file), file])
  if (limitError) throw new Error(limitError)
  result.files.push({ file, relativePath })
}

async function collectDroppedEntry(
  entry: FileSystemEntry,
  parentPath: string,
  result: DroppedFileCollection,
): Promise<void> {
  const relativePath = parentPath ? `${parentPath}/${entry.name}` : entry.name

  if (entry.isFile) {
    if (parentPath && isSensitiveFilePath(relativePath)) {
      result.skippedSensitiveFiles++
      result.skippedPaths.push(relativePath)
      return
    }
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    ).catch(() => null)
    if (file) addDroppedFile(result, file, relativePath)
    else result.failedPaths.push(relativePath)
    return
  }

  if (!entry.isDirectory) {
    result.skippedPaths.push(relativePath)
    return
  }

  let reader: FileSystemDirectoryReader | undefined
  while (true) {
    const firstBatch = !reader
    let children: FileSystemEntry[]
    try {
      reader ??= (entry as FileSystemDirectoryEntry).createReader()
      children = await new Promise<FileSystemEntry[]>(reader.readEntries.bind(reader))
    } catch {
      result.failedPaths.push(relativePath)
      return
    }
    if (children.length === 0) {
      if (firstBatch) result.emptyDirectories.push(relativePath)
      return
    }
    for (const child of children) {
      await collectDroppedEntry(child, relativePath, result)
    }
  }
}

export async function collectDroppedFiles(dataTransfer: DroppedDataTransfer): Promise<DroppedFileCollection> {
  const result: DroppedFileCollection = {
    files: [], skippedSensitiveFiles: 0, skippedPaths: [], failedPaths: [], emptyDirectories: [],
  }
  // The drag data store becomes protected as soon as the drop handler yields.
  const items = Array.from(dataTransfer.items).filter(item => item.kind === 'file')
  const captured = items.map(item => item.webkitGetAsEntry?.() ?? item.getAsFile?.())
  if (items.length === 0) captured.push(...Array.from(dataTransfer.files))

  for (const item of captured) {
    if (!item) continue
    if ('isDirectory' in item) await collectDroppedEntry(item, '', result)
    else addDroppedFile(result, item, item.name)
  }
  return result
}

export function getAttachmentBatchLimitError(
  files: readonly { size: number }[],
): AttachmentBatchLimitError | null {
  if (files.length > MAX_DROPPED_ATTACHMENT_FILES) return 'too_many_files'
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  return totalBytes > MAX_DROPPED_ATTACHMENT_BYTES ? 'total_size_exceeded' : null
}

export function isCompositionInput(meta?: InputCompositionMeta): boolean {
  if (!meta) return false
  if (meta.isComposing || meta.nativeIsComposing) return true

  return meta.inputType === 'insertCompositionText'
    || meta.inputType === 'deleteCompositionText'
    || meta.inputType === 'insertFromComposition'
}

export function resolveAutoCapitalisedInput(
  value: string,
  cursorPosition: number,
  options: AutoCapitalisationOptions,
): AutoCapitalisationResult | null {
  if (!options.enabled || options.isCompositionInput) return null
  if (value.length === 0) return null
  if (value.charAt(0) === '/' || value.charAt(0) === '@' || value.charAt(0) === '#') return null

  const capitalizedFirst = value.charAt(0).toUpperCase()
  if (capitalizedFirst === value.charAt(0)) return null

  return {
    text: capitalizedFirst + value.slice(1),
    cursor: cursorPosition,
  }
}

export function getPrimaryInputAction(input: {
  isProcessing?: boolean
  hasContent: boolean
  disabled?: boolean
  disableSend?: boolean
}): PrimaryInputAction {
  if (input.isProcessing && !input.hasContent) {
    return 'stop'
  }
  return 'send'
}

/**
 * Height the composer reports to its animated container. Compact mode collapses
 * to the bottom bar while the agent works and returns to the measured content
 * height once the turn ends, stops or fails.
 */
export function resolveReportedHeight(input: {
  compactMode?: boolean
  isProcessing?: boolean
  contentHeight: number
  collapsedHeight: number
}): number {
  if (input.compactMode && input.isProcessing) return input.collapsedHeight
  return input.contentHeight
}

export function shouldShowTextInput(_input: {
  compactMode?: boolean
  isProcessing?: boolean
}): boolean {
  return true
}

/**
 * Publish a local input handle into a parent-shared ref without clobbering a
 * sibling instance. AnimatePresence mode="sync" can mount two FreeFormInputs
 * that share ChatDisplay.textareaRef; unmount of the exiting one must not null
 * the survivor's handle or slash/@ menus lose caret geometry and open at (0,0).
 */
export function assignSharedInputHandle<T>(
  internal: { current: T | null },
  external: { current: T | null } | null | undefined,
  handle: T | null,
): void {
  const previous = internal.current
  internal.current = handle
  if (!external) return
  if (handle) {
    external.current = handle
    return
  }
  if (external.current === previous) {
    external.current = null
  }
}
