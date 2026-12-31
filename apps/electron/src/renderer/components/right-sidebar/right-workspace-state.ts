// input: Workspace/session tab scopes, container geometry, and directory toggle state
// output: Pure scoped tab reducers, geometry clamps, directory layout resolution, and capability contracts
// pos: Single state and interface authority for the unified right workspace shell (#367, #368, #369)

import type * as React from 'react'
import { atom } from 'jotai'
import {
  PANEL_EDGE_INSET,
  PANEL_GAP,
  RIGHT_WORKSPACE_DEFAULT_WIDTH,
  RIGHT_WORKSPACE_MIN_WIDTH,
  RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH,
  WORKSPACE_DIRECTORY_MAX_WIDTH,
  WORKSPACE_DIRECTORY_MIN_WIDTH,
  WRITING_ASSISTANT_MIN_WIDTH,
} from '../app-shell/panel-constants'
import {
  closeNovelDocumentTab,
  filterNovelDocumentTabs,
  mapNovelDocumentTabs,
  normalizeRootPath,
  openNovelDocumentTab,
  type NovelDocumentOpenMode,
  type NovelDocumentTabsState,
} from '@/lib/writing-workspace'

export type RightWorkspaceCapabilityId = 'files' | 'browser' | 'diff'

export type WorkspaceDirectoryMode = 'docked' | 'overlay' | 'hidden'

/**
 * Capability module contract for RightWorkspaceHost.
 * #368 (built-in browser) and #369 (tab strip + maximize) plug into this contract
 * without modifying AppShell's outer shell wiring.
 */
export interface RightWorkspaceCapabilityModule {
  id: RightWorkspaceCapabilityId
  label: string
  icon: React.ReactNode
  badge?: string | number
  disabled?: boolean
  disabledReason?: string
  /** Keep DOM mounted across capability switches, panel collapse, and non-workspace routes (e.g., <webview>). */
  keepAlive?: boolean
  render: (context?: { visible: boolean }) => React.ReactNode
}

export type ScopedWorkspaceTabsMap = Record<string, NovelDocumentTabsState>
export type ScopedWorkspaceCapabilitiesMap = Record<string, RightWorkspaceCapabilityId>

export const EMPTY_WORKSPACE_TABS: NovelDocumentTabsState = {
  workspaceRoot: null,
  paths: [],
  activePath: null,
}

export const rightWorkspaceTabsByScopeAtom = atom<ScopedWorkspaceTabsMap>({})
export const rightWorkspaceCapabilityByScopeAtom = atom<ScopedWorkspaceCapabilitiesMap>({})

export function getProjectScopeKey(rootPath: string): string {
  return `project:${normalizeRootPath(rootPath)}`
}

export function getSessionScopeKey(sessionId: string): string {
  return `session:${sessionId}`
}

export function getScopedTabs(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string | null | undefined,
  workspaceRoot: string | null = null,
): NovelDocumentTabsState {
  if (!scopeKey) return EMPTY_WORKSPACE_TABS
  return tabsByScope[scopeKey] ?? { workspaceRoot, paths: [], activePath: null }
}

export function openScopedTab(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string,
  workspaceRoot: string,
  path: string,
  mode: NovelDocumentOpenMode = 'append',
): ScopedWorkspaceTabsMap {
  const current = getScopedTabs(tabsByScope, scopeKey, workspaceRoot)
  const next = openNovelDocumentTab(current, workspaceRoot, path, mode)
  if (next === current) return tabsByScope
  return { ...tabsByScope, [scopeKey]: next }
}

export function closeScopedTab(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string,
  path: string,
): ScopedWorkspaceTabsMap {
  const current = tabsByScope[scopeKey]
  if (!current) return tabsByScope
  const next = closeNovelDocumentTab(current, path)
  if (next === current) return tabsByScope
  return { ...tabsByScope, [scopeKey]: next }
}

export function closeOtherScopedTabs(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string,
  keepPath: string,
): ScopedWorkspaceTabsMap {
  const current = tabsByScope[scopeKey]
  if (!current || !current.paths.includes(keepPath)) return tabsByScope
  if (current.paths.length === 1 && current.activePath === keepPath) return tabsByScope
  return {
    ...tabsByScope,
    [scopeKey]: {
      ...current,
      paths: [keepPath],
      activePath: keepPath,
    },
  }
}

export function closeAllScopedTabs(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string,
): ScopedWorkspaceTabsMap {
  const current = tabsByScope[scopeKey]
  if (!current || (current.paths.length === 0 && current.activePath === null)) return tabsByScope
  return {
    ...tabsByScope,
    [scopeKey]: {
      ...current,
      paths: [],
      activePath: null,
    },
  }
}

export function reorderScopedTabs(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string,
  nextPaths: string[],
): ScopedWorkspaceTabsMap {
  const current = tabsByScope[scopeKey]
  if (!current) return tabsByScope
  const existing = new Set(current.paths)
  const validNext = nextPaths.filter(path => existing.has(path))
  if (validNext.length !== current.paths.length) return tabsByScope
  return {
    ...tabsByScope,
    [scopeKey]: {
      ...current,
      paths: validNext,
    },
  }
}

export function mapScopedTabs(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string,
  mapPath: (path: string) => string,
): ScopedWorkspaceTabsMap {
  const current = tabsByScope[scopeKey]
  if (!current) return tabsByScope
  return {
    ...tabsByScope,
    [scopeKey]: mapNovelDocumentTabs(current, mapPath),
  }
}

export function filterScopedTabs(
  tabsByScope: ScopedWorkspaceTabsMap,
  scopeKey: string,
  keepPath: (path: string) => boolean,
): ScopedWorkspaceTabsMap {
  const current = tabsByScope[scopeKey]
  if (!current) return tabsByScope
  const next = filterNovelDocumentTabs(current, keepPath)
  if (next === current) return tabsByScope
  return { ...tabsByScope, [scopeKey]: next }
}

export interface RightWorkspaceMaxWidthInput {
  shellWidth: number
  activityRailWidth: number
  navigatorWidth: number
  assistantMinWidth?: number
  panelGap?: number
  edgeInset?: number
}

export function getRightWorkspaceMaxWidth({
  shellWidth,
  activityRailWidth,
  navigatorWidth,
  assistantMinWidth = WRITING_ASSISTANT_MIN_WIDTH,
  panelGap = PANEL_GAP,
  edgeInset = PANEL_EDGE_INSET,
}: RightWorkspaceMaxWidthInput): number {
  if (shellWidth <= 0) return RIGHT_WORKSPACE_DEFAULT_WIDTH
  const available = shellWidth - activityRailWidth - navigatorWidth - assistantMinWidth - (panelGap * 2) - edgeInset
  return Math.max(RIGHT_WORKSPACE_MIN_WIDTH, available)
}

export function clampRightWorkspaceWidth(
  width: number,
  maxWidth: number,
  minWidth = RIGHT_WORKSPACE_MIN_WIDTH,
): number {
  const effectiveMax = Math.max(minWidth, maxWidth)
  return Math.min(Math.max(Math.round(width), minWidth), effectiveMax)
}

export function clampDirectoryWidth(width: number, rightWorkspaceWidth: number): number {
  const minDocumentReserve = 260
  const maxForPanel = Math.max(WORKSPACE_DIRECTORY_MIN_WIDTH, rightWorkspaceWidth - minDocumentReserve)
  const effectiveMax = Math.min(WORKSPACE_DIRECTORY_MAX_WIDTH, maxForPanel)
  return Math.min(Math.max(Math.round(width), WORKSPACE_DIRECTORY_MIN_WIDTH), effectiveMax)
}

export function getNarrowOverlayDirectoryWidth(directoryWidth: number, rightWorkspaceWidth: number): number {
  const maxOverlay = Math.max(200, rightWorkspaceWidth - 80)
  return Math.min(Math.max(directoryWidth, 200), maxOverlay)
}

export function isRightWorkspaceWide(
  width: number,
  isMaximized = false,
  availableWidth?: number,
): boolean {
  if (isMaximized) {
    return (availableWidth ?? RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH) >= RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH
  }
  return width >= RIGHT_WORKSPACE_TWO_COLUMN_MIN_WIDTH
}

export interface ResolveDirectoryModeInput {
  isWide: boolean
  hasFiles: boolean
  hasOpenFile: boolean
  wideDirectoryVisible: boolean
  /** Explicit user toggle while narrow; null falls back to auto (open only before any file is selected). */
  narrowDirectoryOverride: boolean | null
}

export function resolveWorkspaceDirectoryMode({
  isWide,
  hasFiles,
  hasOpenFile,
  wideDirectoryVisible,
  narrowDirectoryOverride,
}: ResolveDirectoryModeInput): WorkspaceDirectoryMode {
  if (isWide) {
    return wideDirectoryVisible ? 'docked' : 'hidden'
  }
  if (narrowDirectoryOverride === true) {
    return hasOpenFile ? 'overlay' : 'docked'
  }
  if (narrowDirectoryOverride === false) {
    return 'hidden'
  }
  return !hasOpenFile && hasFiles ? 'docked' : 'hidden'
}

/**
 * Checks whether a rendered collapse button belongs to an actively visible,
 * expanded right workspace (rejecting hidden keepAlive mounts with `aria-expanded="false"`).
 */
export function hasVisibleExpandedRightSidebarButton(root: Pick<Document, 'querySelectorAll'>): boolean {
  const buttons = Array.from(root.querySelectorAll('button[data-testid="collapse-right-workspace"]'))
  return buttons.some((btn) => {
    if (btn.getAttribute('aria-expanded') !== 'true') return false
    if (btn.closest('[aria-hidden="true"]')) return false
    if (btn.getClientRects().length === 0) return false
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && btn instanceof HTMLElement) {
      if (window.getComputedStyle(btn).visibility === 'hidden') return false
    }
    return true
  })
}
