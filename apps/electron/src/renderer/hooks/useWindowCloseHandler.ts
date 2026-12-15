import { requestDocumentLeave } from '../components/files/text-document-state'
import { useEffect } from 'react'
import { useSetAtom, useStore } from 'jotai'
import { useModalRegistry } from '@/context/ModalContext'
import { useDismissibleLayerRegistry } from '@/context/DismissibleLayerContext'
import { panelStackAtom, closePanelAtom, focusedPanelIdAtom } from '@/atoms/panel-stack'
import { isMac } from '@/lib/platform'
import {
  closeActiveRightWorkspaceTab,
  hasActiveRightWorkspaceTab,
  markRightWorkspaceShortcutHandled,
  wasRightWorkspaceShortcutRecentlyHandled,
} from '@/lib/right-workspace-tab-close'
import type { WindowCloseRequest } from '../../shared/types'

/**
 * Hook to handle window close requests with source-aware behavior.
 *
 * - `window-button` closes the window directly.
 * - `keyboard-shortcut` (Cmd/Ctrl+W) uses layered dismissal:
 *   1. Close top dismissible layer / modal
 *   2. Else close active right-workspace tab (when visible)
 *   3. Else close focused panel
 *   4. Else close window
 * - `unknown` follows layered dismissal as a safe fallback.
 *
 * The main process starts a fallback timeout on each close request.
 * cancelCloseWindow() clears it (window stays open).
 * confirmCloseWindow() clears it and destroys the window.
 *
 * This hook should be called once at the app root level.
 */
export function useWindowCloseHandler() {
  const { hasOpenLayers, closeTop } = useDismissibleLayerRegistry()
  const { hasOpenModals, closeTopModal } = useModalRegistry()
  const store = useStore()
  const closePanel = useSetAtom(closePanelAtom)

  useEffect(() => {
    const cleanup = window.electronAPI.onCloseRequested(async (request: WindowCloseRequest) => {
      await window.electronAPI.cancelCloseWindow()
      if (request.source === 'window-button') {
        if (!await requestDocumentLeave()) return
        window.electronAPI.confirmCloseWindow()
        return
      }

      if (request.source === 'keyboard-shortcut' && wasRightWorkspaceShortcutRecentlyHandled()) {
        window.electronAPI.cancelCloseWindow()
        return
      }

      if (hasOpenLayers()) {
        closeTop()
        window.electronAPI.cancelCloseWindow()
        return
      }

      // Backward-compatible fallback for legacy modals not yet migrated.
      if (hasOpenModals()) {
        closeTopModal()
        window.electronAPI.cancelCloseWindow()
        return
      }

      if (await closeActiveRightWorkspaceTab()) {
        window.electronAPI.cancelCloseWindow()
        return
      }

      if (!await requestDocumentLeave()) return

      // Close the focused panel (or last if no focus tracked)
      const panelStack = store.get(panelStackAtom)
      const focusedPanelId = store.get(focusedPanelIdAtom)
      const target = focusedPanelId
        ? panelStack.find(p => p.id === focusedPanelId)
        : panelStack[panelStack.length - 1]
      if (target) {
        closePanel(target.id)
        window.electronAPI.cancelCloseWindow()
      } else {
        // No panels, no modals — close the window
        window.electronAPI.confirmCloseWindow()
      }
    })

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key?.toLowerCase?.() !== 'w') return
      const matchesShortcut = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (!matchesShortcut || event.altKey || event.shiftKey) return
      if (hasOpenLayers() || hasOpenModals()) return
      if (!hasActiveRightWorkspaceTab()) return

      event.preventDefault()
      event.stopPropagation()
      markRightWorkspaceShortcutHandled()
      void closeActiveRightWorkspaceTab()
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      cleanup()
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [hasOpenLayers, closeTop, hasOpenModals, closeTopModal, store, closePanel])
}
