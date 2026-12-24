// input: Native workspace snapshots, project identity, and confirmed filesystem mutations
// output: Stable tree projection, file-open targets, and deterministic catalog/selection/expansion transitions
// pos: Pure workspace-tree state boundary between filesystem truth and React Arborist

import { FILE_EXTENSIONS_PATTERN } from '@craft-agent/ui/file-classification'
import { isNovelDocumentFilePath } from '@/lib/writing-workspace'

export interface WorkspaceCatalogFile {
  path: string
  relativePath: string
}

export interface WorkspaceFileTreeNode {
  id: string
  name: string
  path: string
  relativePath: string
  type: 'root' | 'directory' | 'file'
  fileCount: number
  children?: WorkspaceFileTreeNode[]
}

interface MutableDirectoryNode {
  name: string
  path: string
  relativePath: string
  type: 'root' | 'directory'
  fileCount: number
  directories: Map<string, MutableDirectoryNode>
  files: WorkspaceFileTreeNode[]
}

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
})

const digits = '零一二三四五六七八九'
const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 }

function chapterSortKey(name: string): string {
  return name.replace(/第([零〇一二两三四五六七八九十百千万]+)(?=[章卷节回部篇])/g, (_, numeral: string) => {
    let total = 0
    let number = 0
    for (const char of numeral.replaceAll('两', '二').replaceAll('〇', '零')) {
      const unit = units[char]
      if (!unit) {
        number = number * 10 + digits.indexOf(char)
      } else {
        total = unit === 10000 ? (total + number || 1) * unit : total + (number || 1) * unit
        number = 0
      }
    }
    return `第${total + number}`
  })
}

function compareEntries(left: { name: string }, right: { name: string }): number {
  return collator.compare(chapterSortKey(left.name), chapterSortKey(right.name))
}

export type WorkspaceFileOpenTarget = 'editor' | 'file-handler'

function joinWorkspacePath(rootPath: string, relativePath: string): string {
  const root = rootPath.replace(/[\\/]+$/, '')
  const relative = relativePath.replace(/^[\\/]+/, '')
  return relative ? `${root}/${relative}` : root
}

function normalizeRelativePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function normalizeWorkspacePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

export function isSameOrChildWorkspacePath(
  path: string | null | undefined,
  parentPath: string,
): boolean {
  if (!path) return false
  const normalizedPath = normalizeWorkspacePath(path)
  const normalizedParent = normalizeWorkspacePath(parentPath)
  return normalizedPath === normalizedParent || normalizedPath.startsWith(`${normalizedParent}/`)
}

function joinRelativePath(parentRelativePath: string, name: string): string {
  const parent = normalizeRelativePath(parentRelativePath)
  return parent ? `${parent}/${name}` : name
}

const knownExtensions = new Set(FILE_EXTENSIONS_PATTERN.split('|'))

function getFileExtension(name: string): string | null {
  const match = name.match(/(\.[^/.]+)$/)
  return match?.[1] ?? null
}

export function workspaceRenameStem(entry: WorkspaceFileTreeNode): string {
  const dot = entry.name.lastIndexOf('.')
  return entry.type === 'file' && dot > 0 ? entry.name.slice(0, dot) : entry.name
}

export function resolveWorkspaceRename(entry: WorkspaceFileTreeNode, input: string): string {
  const name = normalizeWorkspaceEntryName(input)
  if (!name || entry.type !== 'file') return input
  const extension = entry.name.slice(workspaceRenameStem(entry).length)
  const supplied = getFileExtension(name)
  if (!extension || supplied?.toLowerCase() === extension.toLowerCase()
    || (supplied && knownExtensions.has(supplied.slice(1).toLowerCase()))) return name
  return name + extension
}

export function getWorkspaceFileOpenTarget(path: string): WorkspaceFileOpenTarget {
  return isNovelDocumentFilePath(path) ? 'editor' : 'file-handler'
}

function normalizeWorkspaceEntryName(input: string): string | null {
  const name = input.trim()
  if (!name || name === '.' || name === '..') return null
  if (/[/\\\u0000-\u001f]/.test(name)) return null
  return name
}

export type WorkspaceCreateEntryKind = 'file' | 'directory'

export function resolveWorkspaceCreateRelativePath(
  parentRelativePath: string,
  input: string,
  kind: WorkspaceCreateEntryKind,
): string | null {
  let name = normalizeWorkspaceEntryName(input)
  if (!name) return null

  if (kind === 'file') {
    const extension = getFileExtension(name)
    if (!extension || !knownExtensions.has(extension.slice(1).toLowerCase())) {
      name = `${name}.md`
    } else if (!isNovelDocumentFilePath(name) || name.length === extension.length) {
      return null
    }
  }

  return joinRelativePath(parentRelativePath, name)
}

export function resolveWorkspaceImportRelativePath(
  parentRelativePath: string,
  sourcePath: string,
): string | null {
  const normalizedSourcePath = sourcePath.trim().replace(/\\/g, '/')
  const name = normalizeWorkspaceEntryName(normalizedSourcePath.split('/').pop() ?? '')
  if (!name) return null

  const extension = getFileExtension(name)
  if (!extension || !isNovelDocumentFilePath(name) || name.length === extension.length) {
    return null
  }

  return joinRelativePath(parentRelativePath, name)
}

function fileName(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath)
  return normalized.slice(normalized.lastIndexOf('/') + 1) || normalized
}

function createDirectoryNode(
  name: string,
  relativePath: string,
  rootPath: string,
  type: 'root' | 'directory' = 'directory',
): MutableDirectoryNode {
  return {
    name,
    path: joinWorkspacePath(rootPath, relativePath),
    relativePath,
    type,
    fileCount: 0,
    directories: new Map(),
    files: [],
  }
}

function ensureDirectory(root: MutableDirectoryNode, relativePath: string, rootPath: string): MutableDirectoryNode {
  const segments = normalizeRelativePath(relativePath).split('/').filter(Boolean)
  let current = root

  for (const segment of segments) {
    const childRelativePath = current.relativePath ? `${current.relativePath}/${segment}` : segment
    let child = current.directories.get(segment)
    if (!child) {
      child = createDirectoryNode(segment, childRelativePath, rootPath)
      current.directories.set(segment, child)
    }
    current = child
  }
  return current
}

function finalizeDirectory(node: MutableDirectoryNode, workspaceId: string): WorkspaceFileTreeNode {
  const children = [
    ...[...node.directories.values()]
      .sort(compareEntries)
      .map(child => finalizeDirectory(child, workspaceId)),
    ...node.files.sort(compareEntries),
  ]
  node.fileCount = children.reduce((count, child) => count + (child.type === 'file' ? 1 : child.fileCount), 0)

  return {
    id: node.type === 'root'
      ? `writing:project:${workspaceId}`
      : `writing:folder:${node.relativePath}`,
    name: node.name,
    path: node.path,
    relativePath: node.relativePath,
    type: node.type,
    fileCount: node.fileCount,
    // Empty directories must retain [] so React Arborist treats them as folders.
    children,
  }
}

/**
 * Default open nodes for a workspace with no persisted expand state.
 * Content folders are user-owned organization, not application-defined schema.
 */
export function getDefaultWritingExpandedIds(workspaceId: string): string[] {
  return [`writing:project:${workspaceId}`]
}

export function collectWorkspaceTreeDirectoryIds(root: WorkspaceFileTreeNode): string[] {
  const ids: string[] = []
  const visit = (node: WorkspaceFileTreeNode): void => {
    if (node.type === 'file') return
    ids.push(node.id)
    for (const child of node.children ?? []) visit(child)
  }
  visit(root)
  return ids
}

export function readWorkspaceCatalogRevision(
  revisions: ReadonlyMap<string, number>,
  rootPath: string,
): number {
  return revisions.get(rootPath) ?? 0
}

export function advanceWorkspaceCatalogRevision(
  revisions: Map<string, number>,
  rootPath: string,
): number {
  const nextRevision = readWorkspaceCatalogRevision(revisions, rootPath) + 1
  revisions.set(rootPath, nextRevision)
  return nextRevision
}

interface WorkspaceTreeExpansionDeltaInput {
  directoryIds: ReadonlySet<string>
  expandedIds: ReadonlySet<string>
  appliedExpandedIds: ReadonlySet<string>
}

interface WorkspaceTreeExpansionDelta {
  desiredExpandedIds: Set<string>
  openIds: string[]
  closeIds: string[]
}

/**
 * Reconciles only directories whose open state changed.
 *
 * Large closed subtrees never participate in an expand/collapse transition;
 * the work is bounded by expanded nodes rather than the whole catalog.
 */
export function getWorkspaceTreeExpansionDelta({
  directoryIds,
  expandedIds,
  appliedExpandedIds,
}: WorkspaceTreeExpansionDeltaInput): WorkspaceTreeExpansionDelta {
  const desiredExpandedIds = new Set<string>()
  for (const id of expandedIds) {
    if (directoryIds.has(id)) desiredExpandedIds.add(id)
  }

  return {
    desiredExpandedIds,
    openIds: [...desiredExpandedIds].filter(id => !appliedExpandedIds.has(id)),
    closeIds: [...appliedExpandedIds].filter(id => !desiredExpandedIds.has(id)),
  }
}

interface WorkspaceDeletionEntry {
  path: string
  relativePath: string
  type: 'file' | 'directory'
}

interface ReduceWorkspaceStateAfterDeletionInput<TFile extends WorkspaceCatalogFile> {
  files: readonly TFile[]
  directories: readonly string[]
  expandedIds: ReadonlySet<string>
  selectedPath: string | null
  entry: WorkspaceDeletionEntry
}

interface WorkspaceStateAfterDeletion<TFile extends WorkspaceCatalogFile> {
  files: TFile[]
  directories: string[]
  expandedIds: Set<string>
  selectedPath: string | null
}

/**
 * Applies a confirmed delete as one deterministic UI transition.
 *
 * The next selection follows the current catalog order: first surviving file
 * after the deleted subtree, then the nearest surviving file before it.
 */
export function reduceWorkspaceStateAfterDeletion<TFile extends WorkspaceCatalogFile>({
  files,
  directories,
  expandedIds,
  selectedPath,
  entry,
}: ReduceWorkspaceStateAfterDeletionInput<TFile>): WorkspaceStateAfterDeletion<TFile> {
  const isDeletedFile = (file: WorkspaceCatalogFile): boolean => (
    isSameOrChildWorkspacePath(file.path, entry.path)
  )
  const selectionWasDeleted = isSameOrChildWorkspacePath(selectedPath, entry.path)
  const selectionIndex = selectionWasDeleted
    ? Math.max(
        files.findIndex(file => file.path === selectedPath),
        files.findIndex(isDeletedFile),
      )
    : -1
  const remainingFiles = files.filter(file => !isDeletedFile(file))

  let nextSelectedPath = selectedPath
  if (selectionWasDeleted) {
    nextSelectedPath = null
    for (let index = selectionIndex + 1; index < files.length; index += 1) {
      const candidate = files[index]
      if (candidate && !isDeletedFile(candidate)) {
        nextSelectedPath = candidate.path
        break
      }
    }
    if (!nextSelectedPath) {
      for (let index = selectionIndex - 1; index >= 0; index -= 1) {
        const candidate = files[index]
        if (candidate && !isDeletedFile(candidate)) {
          nextSelectedPath = candidate.path
          break
        }
      }
    }
  }

  if (entry.type !== 'directory') {
    return {
      files: remainingFiles,
      directories: [...directories],
      expandedIds: new Set(expandedIds),
      selectedPath: nextSelectedPath,
    }
  }

  const folderId = `writing:folder:${entry.relativePath}`
  return {
    files: remainingFiles,
    directories: directories.filter(directory => (
      !isSameOrChildWorkspacePath(directory, entry.relativePath)
    )),
    expandedIds: new Set(
      [...expandedIds].filter(id => id !== folderId && !id.startsWith(`${folderId}/`)),
    ),
    selectedPath: nextSelectedPath,
  }
}

export interface BuildWorkspaceFileTreeInput {
  workspaceId: string
  workspaceName: string
  rootPath: string
  files: readonly WorkspaceCatalogFile[]
  directories: readonly string[]
}

export function buildWorkspaceFileTree({
  workspaceId,
  workspaceName,
  rootPath,
  files,
  directories,
}: BuildWorkspaceFileTreeInput): WorkspaceFileTreeNode {
  const root = createDirectoryNode(workspaceName, '', rootPath, 'root')

  for (const directory of directories) {
    ensureDirectory(root, directory, rootPath)
  }

  for (const file of files) {
    const normalizedRelativePath = normalizeRelativePath(file.relativePath)
    if (!normalizedRelativePath) continue
    const lastSeparator = normalizedRelativePath.lastIndexOf('/')
    const parentRelativePath = lastSeparator >= 0 ? normalizedRelativePath.slice(0, lastSeparator) : ''
    const parent = ensureDirectory(root, parentRelativePath, rootPath)
    parent.files.push({
      id: `writing:file:${file.path}`,
      name: fileName(normalizedRelativePath),
      path: file.path,
      relativePath: normalizedRelativePath,
      type: 'file',
      fileCount: 1,
    })
  }

  return finalizeDirectory(root, workspaceId)
}
