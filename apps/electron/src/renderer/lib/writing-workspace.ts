// input: Full workspace catalogs, file changes, and workspace/session root paths
// output: Browser-safe writing-document capability, workspace projection, starter-layout decisions, and tab helpers
// pos: Renderer adapter between workspace files and writing workspace UI

import type { Message } from '@craft-agent/core'
import type { FileChange } from '@craft-agent/ui'
import { groupMessagesByTurn } from '@craft-agent/ui/chat/turn-utils'
import {
  categorizeNovelPath,
  type WritingFileCategory,
} from '@craft-agent/shared/writing/file-categories'
import type { FileSearchResult } from '@craft-agent/shared/protocol'
import { collectFileChangesFromActivities } from './file-changes'

export type NovelWorkspaceTab =
  | 'manuscript'
  | 'outline'
  | 'characters'
  | 'locations'
  | 'style'
  | 'state'
  | 'timeline'
  | 'analysis'
  | 'work'
  | 'changes'

export interface NovelWorkspaceFile {
  path: string
  relativePath: string
  modifiedAt?: number
}

export interface NovelDocumentTabsState {
  workspaceRoot: string | null
  paths: string[]
  activePath: string | null
}

export type NovelDocumentOpenMode = 'append' | 'replace'

const NOVEL_DOCUMENT_FILE_EXTENSIONS = new Set(['md', 'txt'])

export function isNovelDocumentFilePath(filePath: string): boolean {
  const basename = filePath.replace(/\\/g, '/').split('/').pop() ?? filePath
  const dotIndex = basename.lastIndexOf('.')
  if (dotIndex <= 0) return false
  return NOVEL_DOCUMENT_FILE_EXTENSIONS.has(basename.slice(dotIndex + 1).toLowerCase())
}

export function openNovelDocumentTab(
  state: NovelDocumentTabsState,
  workspaceRoot: string,
  path: string,
  mode: NovelDocumentOpenMode = 'append',
): NovelDocumentTabsState {
  if (state.workspaceRoot !== workspaceRoot) {
    return { workspaceRoot, paths: [path], activePath: path }
  }
  if (state.activePath === path) return state
  if (state.paths.includes(path)) {
    return { ...state, activePath: path }
  }
  if (mode === 'replace' && state.activePath && state.paths.includes(state.activePath)) {
    return {
      workspaceRoot,
      paths: state.paths.map(openPath => openPath === state.activePath ? path : openPath),
      activePath: path,
    }
  }
  return {
    workspaceRoot,
    paths: [...state.paths, path],
    activePath: path,
  }
}

export function closeNovelDocumentTab(
  state: NovelDocumentTabsState,
  path: string,
): NovelDocumentTabsState {
  const closedIndex = state.paths.indexOf(path)
  if (closedIndex === -1) return state

  const paths = state.paths.filter(openPath => openPath !== path)
  if (state.activePath !== path) return { ...state, paths }

  return {
    ...state,
    paths,
    activePath: paths[closedIndex] ?? paths[closedIndex - 1] ?? null,
  }
}

export function reorderTabPaths(
  paths: readonly string[],
  sourcePath: string,
  targetPath: string,
  position: 'before' | 'after' = 'before',
): string[] {
  if (sourcePath === targetPath) return [...paths]
  const sourceIndex = paths.indexOf(sourcePath)
  const targetIndex = paths.indexOf(targetPath)
  if (sourceIndex === -1 || targetIndex === -1) return [...paths]

  const withoutSource = paths.filter(path => path !== sourcePath)
  const adjustedTargetIndex = withoutSource.indexOf(targetPath)
  if (adjustedTargetIndex === -1) return [...paths]

  const insertIndex = position === 'after' ? adjustedTargetIndex + 1 : adjustedTargetIndex
  return [
    ...withoutSource.slice(0, insertIndex),
    sourcePath,
    ...withoutSource.slice(insertIndex),
  ]
}

export function reorderNovelDocumentTabs(
  state: NovelDocumentTabsState,
  sourcePath: string,
  targetPath: string,
  position: 'before' | 'after' = 'before',
): NovelDocumentTabsState {
  const paths = reorderTabPaths(state.paths, sourcePath, targetPath, position)
  if (paths.length === state.paths.length && paths.every((path, index) => path === state.paths[index])) {
    return state
  }
  return { ...state, paths }
}

export function closeOtherNovelDocumentTabs(
  state: NovelDocumentTabsState,
  keepPath: string,
): NovelDocumentTabsState {
  if (!state.paths.includes(keepPath)) return state
  if (state.paths.length === 1 && state.activePath === keepPath) return state
  return {
    ...state,
    paths: [keepPath],
    activePath: keepPath,
  }
}

export function closeAllNovelDocumentTabs(
  state: NovelDocumentTabsState,
): NovelDocumentTabsState {
  if (state.paths.length === 0 && state.activePath === null) return state
  return {
    ...state,
    paths: [],
    activePath: null,
  }
}

export function mapNovelDocumentTabs(
  state: NovelDocumentTabsState,
  mapPath: (path: string) => string,
): NovelDocumentTabsState {
  const paths = [...new Set(state.paths.map(mapPath))]
  return {
    ...state,
    paths,
    activePath: state.activePath ? mapPath(state.activePath) : null,
  }
}

export function filterNovelDocumentTabs(
  state: NovelDocumentTabsState,
  keepPath: (path: string) => boolean,
): NovelDocumentTabsState {
  if (state.paths.every(keepPath)) return state

  const activeIndex = state.activePath ? state.paths.indexOf(state.activePath) : -1
  const paths = state.paths.filter(keepPath)
  if (!state.activePath || keepPath(state.activePath)) return { ...state, paths }

  const activePath = state.paths.slice(activeIndex + 1).find(keepPath)
    ?? state.paths.slice(0, activeIndex).reverse().find(keepPath)
    ?? null
  return { ...state, paths, activePath }
}

export function areNovelWorkspaceFilesEqual(left: readonly NovelWorkspaceFile[], right: readonly NovelWorkspaceFile[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (!a || !b) return false
    if (a.path !== b.path || a.relativePath !== b.relativePath || a.modifiedAt !== b.modifiedAt) return false
  }
  return true
}

export type NovelWorkspaceFileSectionId =
  | 'manuscript'
  | 'outline'
  | 'characters'
  | 'locations'
  | 'style'
  | 'state'
  | 'timeline'
  | 'analysis'
  | 'work'
  | 'other'

export interface NovelWorkspaceSection {
  id: NovelWorkspaceFileSectionId
  files: NovelWorkspaceFile[]
}

export type NovelWorkspaceTree = Record<NovelWorkspaceFileSectionId, NovelWorkspaceSection>

export interface NovelSectionSummary {
  count: number
  latestModifiedAt?: number
}

export type NovelFileChangeGroups = Record<WritingFileCategory, FileChange[]>

export interface NovelWorkspaceFileDisplayDescriptor {
  labelKey?: `writing.fileLabels.${string}`
  labelParams?: Record<string, string>
  fallbackTitle: string
}

export interface NovelWorkspaceRootCandidates {
  activeWorkspaceRootPath?: string
  sessionWorkingDirectory?: string
}

export function shouldUseEmptyProjectStarterLayout({
  isSessionsRoute,
  fileCount,
  directoryCount,
  loadedMessageCount,
  persistedMessageCount = 0,
  lastFinalMessageId,
}: {
  isSessionsRoute: boolean
  fileCount: number
  directoryCount: number
  loadedMessageCount: number
  persistedMessageCount?: number
  lastFinalMessageId?: string
}): boolean {
  return isSessionsRoute
    && fileCount === 0
    && directoryCount === 0
    && loadedMessageCount === 0
    && persistedMessageCount === 0
    && !lastFinalMessageId
}

const SHORT_FORM_WORKSPACE_SIGNAL_PATHS = new Set([
  '全局/简报.md',
  '全局/大纲.md',
  '全局/人物.md',
])
const SHORT_FORM_VISIBLE_ROOT_DIRECTORIES = ['正文', '全局', '自由区'] as const
const SHORT_FORM_GLOBAL_INFO_FILE_ORDER = [
  '全局/创作要求.md',
  '全局/简报.md',
  '全局/大纲.md',
  '全局/人物.md',
] as const
const SHORT_FORM_GLOBAL_INFO_FILE_INDEX = new Map<string, number>(
  SHORT_FORM_GLOBAL_INFO_FILE_ORDER.map((path, index) => [path, index])
)

const VISIBLE_NOVEL_WORKSPACE_ROOTS = new Set([
  '正文',
  '全局',
  '自由区',
  'story',
  'bible',
  'state',
  'timeline',
  '大纲',
  '追踪',
  '参考资料',
  '拆文库',
  '对标',
  '剧本',
  '角色',
  '场景',
  '逻辑',
])

export const NOVEL_WORKSPACE_DETECTION_QUERIES = [
  'craft-writing.json',
  '.craft-agent/craft-writing.json',
] as const

export function getNovelFileChangeActivityKey(session: { messages?: readonly {
  role?: string
  id?: string
  toolName?: string
  toolStatus?: string
  error?: string
}[] } | null | undefined): string {
  const messages = session?.messages
  if (!messages?.length) return ''

  const parts: string[] = []
  for (const message of messages) {
    if (message.role !== 'tool') continue
    if (message.toolName !== 'Edit' && message.toolName !== 'Write') continue
    parts.push(`${message.id ?? ''}:${message.toolName}:${message.toolStatus ?? ''}:${message.error ?? ''}`)
  }
  return parts.join('\n')
}

// A cached tree can cover a change only after a read for that session.
export function getNovelFileChangeSignature(sessionId: string | null | undefined, changes: FileChange[]): string {
  if (!changes.length) return ''
  return [sessionId, ...changes.map(change =>
    `${change.id}:${change.filePath}:${change.changeKind}:${change.error ?? ''}`
  )].join('\n')
}

export interface LatestNovelFileChangesOptions {
  messages?: readonly Message[] | null
  basePath?: string
  fallbackChanges?: FileChange[]
}

function isTimestampOrdered(messages: readonly Message[]): boolean {
  for (let i = 1; i < messages.length; i += 1) {
    if (messages[i - 1]!.timestamp > messages[i]!.timestamp) return false
  }
  return true
}

function isFileChangeToolMessage(message: Message): boolean {
  return message.role === 'tool' && (message.toolName === 'Edit' || message.toolName === 'Write')
}

function isFinalAssistantMessage(message: Message): boolean {
  return message.role === 'assistant' && !message.isIntermediate && !message.isPending && !message.isStreaming
}

function isStandaloneTurnBoundary(message: Message): boolean {
  if (message.role === 'user' || message.role === 'auth-request' || message.role === 'error' || message.role === 'warning') {
    return true
  }
  if (message.role === 'info') return message.statusType !== 'compaction_complete'
  return message.role === 'plan' || isFinalAssistantMessage(message)
}

function findAssistantTurnSliceStart(messages: readonly Message[], toolIndex: number): number {
  for (let i = toolIndex - 1; i >= 0; i -= 1) {
    if (isStandaloneTurnBoundary(messages[i]!)) return i + 1
  }
  return 0
}

function findAssistantTurnSliceEnd(messages: readonly Message[], toolIndex: number): number {
  for (let i = toolIndex + 1; i < messages.length; i += 1) {
    const message = messages[i]!
    if (message.role === 'user' || message.role === 'auth-request' || message.role === 'error' || message.role === 'warning') {
      return i
    }
    if (message.role === 'info' && message.statusType !== 'compaction_complete') return i
    if (message.role === 'plan' || isFinalAssistantMessage(message)) return i + 1
  }
  return messages.length
}

function collectLatestNovelFileChangesFromGroupedMessages(messages: Message[], basePath: string | undefined): FileChange[] {
  const turns = groupMessagesByTurn(messages)
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]
    if (turn?.type !== 'assistant') continue
    const changes = collectFileChangesFromActivities(turn.activities, { basePath })
    if (changes.length > 0) return changes
  }
  return []
}

export function getLatestNovelFileChangesFromMessages({
  messages,
  basePath,
  fallbackChanges = [],
}: LatestNovelFileChangesOptions): FileChange[] {
  if (!messages?.length) return []

  if (!isTimestampOrdered(messages)) {
    const changes = collectLatestNovelFileChangesFromGroupedMessages([...messages], basePath)
    return changes.length > 0 ? changes : fallbackChanges
  }

  let cursor = messages.length - 1
  while (cursor >= 0) {
    let toolIndex = -1
    for (let i = cursor; i >= 0; i -= 1) {
      if (isFileChangeToolMessage(messages[i]!)) {
        toolIndex = i
        break
      }
    }
    if (toolIndex === -1) return fallbackChanges

    const start = findAssistantTurnSliceStart(messages, toolIndex)
    const end = findAssistantTurnSliceEnd(messages, toolIndex)
    const changes = collectLatestNovelFileChangesFromGroupedMessages(messages.slice(start, end), basePath)
    if (changes.length > 0) return changes
    cursor = start - 1
  }

  return fallbackChanges
}

function createEmptyTree(): NovelWorkspaceTree {
  return {
    manuscript: { id: 'manuscript', files: [] },
    outline: { id: 'outline', files: [] },
    characters: { id: 'characters', files: [] },
    locations: { id: 'locations', files: [] },
    style: { id: 'style', files: [] },
    state: { id: 'state', files: [] },
    timeline: { id: 'timeline', files: [] },
    analysis: { id: 'analysis', files: [] },
    work: { id: 'work', files: [] },
    other: { id: 'other', files: [] },
  }
}

function createEmptyChangeGroups(): NovelFileChangeGroups {
  return {
    manuscript: [],
    outline: [],
    characters: [],
    locations: [],
    style: [],
    state: [],
    timeline: [],
    analysis: [],
    work: [],
    other: [],
  }
}

const relativePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
})

function sortByRelativePath(a: NovelWorkspaceFile, b: NovelWorkspaceFile): number {
  return relativePathCollator.compare(a.relativePath, b.relativePath)
}

function stripRootPath(path: string, rootPath: string): string {
  const normalizedPath = path.replace(/\\/g, '/')
  const normalizedRoot = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalizedRoot) return normalizedPath
  if (normalizedPath === normalizedRoot) return ''
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return normalizedPath.slice(normalizedRoot.length + 1)
  }
  return normalizedPath
}

export function getNovelWorkspaceRelativePath(path: string, rootPath: string): string {
  return stripRootPath(path, rootPath)
}

export function isNovelWorkspaceFilePathInRoot(path: string, rootPath: string): boolean {
  return isSameOrChildPath(normalizeRootPath(path), normalizeRootPath(rootPath))
}

export function normalizeRootPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

function isSameOrChildPath(path: string, rootPath: string): boolean {
  return path === rootPath || path.startsWith(`${rootPath}/`)
}

function normalizeRelativePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '')
}

export function isVisibleNovelWorkspaceAssetPath(path: string): boolean {
  const normalized = normalizeRelativePath(path).replace(/\/+$/, '')
  if (!normalized) return false
  const [root] = normalized.split('/')
  return VISIBLE_NOVEL_WORKSPACE_ROOTS.has(root)
}

function basename(path: string): string {
  const normalized = normalizeRelativePath(path)
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

function stripMarkdownExtension(filename: string): string {
  return filename.replace(/\.md$/i, '')
}

function normalizeChapterNumber(rawNumber: string): string {
  const parsed = Number(rawNumber)
  return Number.isFinite(parsed) ? String(parsed) : rawNumber.replace(/^0+/, '') || rawNumber
}

function humanizeFileStem(stem: string): string {
  return stem
    .replace(/^_+|_+$/g, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, char => char.toUpperCase())
}

function descriptor(
  fallbackTitle: string,
  labelKey?: NovelWorkspaceFileDisplayDescriptor['labelKey'],
  labelParams?: Record<string, string>
): NovelWorkspaceFileDisplayDescriptor {
  return {
    ...(labelKey ? { labelKey } : {}),
    ...(labelParams ? { labelParams } : {}),
    fallbackTitle,
  }
}

const FIXED_NOVEL_FILE_DESCRIPTORS: Record<string, NovelWorkspaceFileDisplayDescriptor> = {
  'bible/style.md': descriptor('Style guide', 'writing.fileLabels.styleGuide'),
  'bible/structure.md': descriptor('Narrative structure', 'writing.fileLabels.narrativeStructure'),
  'bible/characters/_template.md': descriptor('Character template', 'writing.fileLabels.characterTemplate'),
  'bible/universe/_template.md': descriptor('Location template', 'writing.fileLabels.locationTemplate'),
  'story/synopsis.md': descriptor('Synopsis', 'writing.fileLabels.synopsis'),
  'story/plan.md': descriptor('Chapter plan', 'writing.fileLabels.chapterPlan'),
  'timeline/current-chapter.md': descriptor('Current chapter timeline', 'writing.fileLabels.currentChapterTimeline'),
  'timeline/history.md': descriptor('Story history', 'writing.fileLabels.storyHistory'),
  'state/template/characters.md': descriptor('Character state', 'writing.fileLabels.characterState'),
  'state/template/knowledge.md': descriptor('Knowledge state', 'writing.fileLabels.knowledgeState'),
  'state/template/situation.md': descriptor('Situation state', 'writing.fileLabels.situationState'),
  '全局/创作要求.md': descriptor('创作要求'),
  '全局/简报.md': descriptor('简报'),
  '全局/大纲.md': descriptor('大纲'),
  '全局/人物.md': descriptor('人物'),
}

export function describeNovelWorkspaceFile(fileOrPath: NovelWorkspaceFile | string): NovelWorkspaceFileDisplayDescriptor {
  const relativePath = typeof fileOrPath === 'string' ? fileOrPath : fileOrPath.relativePath
  const normalizedPath = normalizeRelativePath(relativePath)
  const fixedDescriptor = FIXED_NOVEL_FILE_DESCRIPTORS[normalizedPath]

  if (fixedDescriptor) return fixedDescriptor

  const fileStem = stripMarkdownExtension(basename(normalizedPath))
  const chapterMatch = normalizedPath.match(/^story\/chapters\/chapter[-_ ]*(\d+)\.md$/i)

  if (chapterMatch?.[1]) {
    const number = normalizeChapterNumber(chapterMatch[1])
    return descriptor('Chapter ' + number, 'writing.fileLabels.chapter', { number })
  }

  const fallbackTitle = humanizeFileStem(fileStem)
  return descriptor(fallbackTitle || normalizedPath)
}

export function getNovelWorkspaceCandidateRoots({
  activeWorkspaceRootPath,
  sessionWorkingDirectory,
}: NovelWorkspaceRootCandidates): string[] {
  const activeRoot = typeof activeWorkspaceRootPath === 'string' && activeWorkspaceRootPath.trim().length > 0
    ? normalizeRootPath(activeWorkspaceRootPath)
    : null
  const sessionRoot = typeof sessionWorkingDirectory === 'string' && sessionWorkingDirectory.trim().length > 0
    ? normalizeRootPath(sessionWorkingDirectory)
    : null
  const roots = [
    activeRoot,
    sessionRoot && (!activeRoot || isSameOrChildPath(sessionRoot, activeRoot)) ? sessionRoot : null,
  ].filter((path): path is string => !!path)

  return [...new Set(roots)]
}

export function buildNovelWorkspaceTree(files: NovelWorkspaceFile[]): NovelWorkspaceTree {
  const tree = createEmptyTree()

  for (const file of files) {
    const category = categorizeNovelPath(file.relativePath)
    tree[category].files.push(file)
  }

  for (const section of Object.values(tree)) {
    section.files.sort(sortByRelativePath)
  }

  return tree
}

export function isShortFormNovelWorkspaceFiles(files: NovelWorkspaceFile[]): boolean {
  return files.some((file) => {
    const relativePath = normalizeRelativePath(file.relativePath)
    return SHORT_FORM_WORKSPACE_SIGNAL_PATHS.has(relativePath) || relativePath.startsWith('自由区/')
      || relativePath.startsWith('正文/')
  })
}

export function getNovelWorkspaceVisibleRootDirectories(files: NovelWorkspaceFile[]): readonly string[] {
  return isShortFormNovelWorkspaceFiles(files) ? SHORT_FORM_VISIBLE_ROOT_DIRECTORIES : []
}

export function getShortFormGlobalInfoFiles(tree: NovelWorkspaceTree): NovelWorkspaceFile[] {
  const files = [
    ...tree.style.files,
    ...tree.outline.files,
    ...tree.characters.files,
    ...tree.analysis.files,
  ]

  return files
    .filter((file) => SHORT_FORM_GLOBAL_INFO_FILE_INDEX.has(normalizeRelativePath(file.relativePath)))
    .sort((a, b) => {
      const aIndex = SHORT_FORM_GLOBAL_INFO_FILE_INDEX.get(normalizeRelativePath(a.relativePath)) ?? Number.MAX_SAFE_INTEGER
      const bIndex = SHORT_FORM_GLOBAL_INFO_FILE_INDEX.get(normalizeRelativePath(b.relativePath)) ?? Number.MAX_SAFE_INTEGER
      return aIndex - bIndex || sortByRelativePath(a, b)
    })
}

export function selectDefaultNovelTab(tree: NovelWorkspaceTree): NovelWorkspaceTab {
  if (tree.manuscript.files.length > 0) return 'manuscript'
  if (tree.outline.files.length > 0) return 'outline'
  if (tree.characters.files.length > 0) return 'characters'
  return 'outline'
}

export function summarizeNovelSection(files: NovelWorkspaceFile[]): NovelSectionSummary {
  const modifiedTimes = files
    .map((file) => file.modifiedAt)
    .filter((value): value is number => typeof value === 'number')

  return {
    count: files.length,
    latestModifiedAt: modifiedTimes.length > 0 ? Math.max(...modifiedTimes) : undefined,
  }
}

export function groupNovelFileChanges(changes: FileChange[], rootPath = ''): NovelFileChangeGroups {
  const groups = createEmptyChangeGroups()

  for (const change of changes) {
    const category = categorizeNovelFileChange(change, rootPath)
    groups[category].push(change)
  }

  return groups
}

export function groupReviewableNovelFileChanges(changes: FileChange[], rootPath = ''): NovelFileChangeGroups {
  const groups = createEmptyChangeGroups()

  for (const change of changes) {
    const category = categorizeNovelFileChange(change, rootPath)
    groups[category].push(change)
  }

  return groups
}

export function filterReviewableNovelFileChanges(changes: FileChange[], _rootPath = ''): FileChange[] {
  return changes
}

function categorizeNovelFileChange(change: FileChange, rootPath: string): WritingFileCategory {
  const relativePath = rootPath
    ? stripRootPath(change.filePath, rootPath)
    : change.filePath
  return categorizeNovelPath(relativePath)
}

export function mapSearchResultsToNovelWorkspaceFiles(results: FileSearchResult[]): NovelWorkspaceFile[] {
  const files: NovelWorkspaceFile[] = []
  const seen = new Set<string>()

  for (const result of results) {
    if (result.type !== 'file') continue
    if (seen.has(result.path)) continue

    seen.add(result.path)
    files.push({
      path: result.path,
      relativePath: result.relativePath,
    })
  }

  return files
}

export interface NativeWorkspaceCatalog {
  files: NovelWorkspaceFile[]
  directories: string[]
}

export function mergeNewWorkspacePaths(current: NativeWorkspaceCatalog, next: NativeWorkspaceCatalog): NativeWorkspaceCatalog {
  const known = new Set(current.files.map(file => file.path))
  const files = [...current.files, ...next.files.filter(file => !known.has(file.path))]
  const directories = [...new Set([...current.directories, ...next.directories])]
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true, sensitivity: 'base' }))
  directories.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
  return { files, directories }
}

export function mapNativeWorkspaceCatalog(results: FileSearchResult[]): NativeWorkspaceCatalog {
  const files: NovelWorkspaceFile[] = []
  const directories: string[] = []
  const seenPaths = new Set<string>()

  for (const result of results) {
    if (seenPaths.has(result.path)) continue
    seenPaths.add(result.path)

    if (result.type === 'directory') {
      directories.push(result.relativePath)
      continue
    }

    files.push({
      path: result.path,
      relativePath: result.relativePath,
    })
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true, sensitivity: 'base' }))
  directories.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
  return { files, directories }
}

export function detectNovelProjectFromSearchResults(results: FileSearchResult[]): boolean {
  return results.some((result) => (
    result.relativePath === 'craft-writing.json'
    || result.relativePath === '.craft-agent/craft-writing.json'
  ) && result.type === 'file')
}
