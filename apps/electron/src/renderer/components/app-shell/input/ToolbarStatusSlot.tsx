// input: Toolbar priority state, session ID, and browser-pane IPC events
// output: Escape overlay, or a status row for the separate browser window AI is using or a page it could not show
// pos: Input-toolbar status owner and renderer-side browser-pane state sync

import * as React from 'react'
import { motion, AnimatePresence } from 'motion/react'
import { Globe } from 'lucide-react'
import { useAtomValue, useSetAtom } from 'jotai'
import { useTranslation, Trans } from 'react-i18next'
import { Spinner } from '@craft-agent/ui'
import { cn } from '@/lib/utils'
import { Kbd } from '@/components/ui/kbd'
import { getHostname, getThemeLuminance } from '@/components/browser/utils'
import {
  browserWindowForSessionAtomFamily,
  removeBrowserInstanceAtom,
  setBrowserInstancesAtom,
  unseenBrowserPageAtomFamily,
  updateBrowserInstanceAtom,
} from '@/atoms/browser-pane'
import type { BrowserInstanceInfo } from '../../../../shared/types'

interface ToolbarStatusSlotProps {
  /** Whether the escape interrupt overlay should be visible (highest priority) */
  showEscapeOverlay: boolean
  /** Session ID to find the bound browser instance */
  sessionId?: string
}

export function ToolbarStatusSlot({
  showEscapeOverlay,
  sessionId,
}: ToolbarStatusSlotProps) {
  const { t } = useTranslation()
  const browserInstance = useAtomValue(browserWindowForSessionAtomFamily(sessionId))
  const unseenPage = useAtomValue(unseenBrowserPageAtomFamily(sessionId))
  const setBrowserInstances = useSetAtom(setBrowserInstancesAtom)
  const updateBrowserInstance = useSetAtom(updateBrowserInstanceAtom)
  const removeBrowserInstance = useSetAtom(removeBrowserInstanceAtom)

  React.useEffect(() => {
    const browserPane = window.electronAPI?.browserPane
    if (!browserPane || !window.electronAPI.isChannelAvailable('browser-pane:list')) return

    void browserPane.list()
      .then(setBrowserInstances)
      .catch((error) => console.warn('[ToolbarStatusSlot] Failed to list browser panes:', error))

    const stopStateChanges = browserPane.onStateChanged(updateBrowserInstance)
    const stopRemovals = browserPane.onRemoved(removeBrowserInstance)

    return () => {
      stopStateChanges()
      stopRemovals()
    }
  }, [removeBrowserInstance, setBrowserInstances, updateBrowserInstance])

  // Priority resolution: escape interrupt > browser status
  const showBrowser = !showEscapeOverlay && browserInstance !== null

  const handleBrowserClick = React.useCallback((instanceId: string) => {
    window.electronAPI?.browserPane?.focus?.(instanceId)
  }, [])

  return (
    <AnimatePresence>
      {showEscapeOverlay && (
        <motion.div
          key="escape"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          className={cn(
            "absolute inset-0 z-10",
            "rounded-b-[19px]",
            "shadow-tinted",
            "flex items-center justify-center",
            "pointer-events-auto",
          )}
          style={{
            '--shadow-color': 'var(--info-rgb)',
            backgroundColor: 'color-mix(in srgb, var(--info) 10%, var(--background))',
            color: 'color-mix(in oklab, var(--info) 30%, var(--foreground))',
          } as React.CSSProperties}
        >
          <span className="text-sm font-medium flex items-center gap-1.5">
            <Trans
              i18nKey="toolbar.escapeToInterrupt"
              components={{ kbd: <Kbd className="text-inherit bg-current/10" /> }}
            />
          </span>
        </motion.div>
      )}

      {showBrowser && browserInstance && (
        <BrowserStatusBar
          key="browser"
          instance={browserInstance}
          label={browserInstance.agentControlStopping
            ? t('chat.stopping')
            : t('chat.usingConnection', { name: getHostname(browserInstance.url) })}
          onClick={() => handleBrowserClick(browserInstance.id)}
        />
      )}

      {!showEscapeOverlay && !browserInstance && unseenPage && (
        <BrowserStatusBar
          key="unseen-page"
          testId="browser-opened-hint"
          instance={unseenPage}
          label={t('browser.openedHint')}
          onClick={() => window.dispatchEvent(new CustomEvent('craft:show-browser-page', { detail: { sessionId } }))}
        />
      )}
    </AnimatePresence>
  )
}

/**
 * Browser status row — shows when the agent is actively using a separate browser window, or opened a page
 * that has no room beside the conversation.
 * It takes its own row above the controls: Stop, Send and the menus must stay reachable meanwhile.
 * Uses the site's theme color as background with luminance-based text contrast.
 */
function BrowserStatusBar({
  instance,
  label,
  onClick,
  testId,
}: {
  instance: BrowserInstanceInfo
  label: string
  onClick: () => void
  testId?: string
}) {
  const themeColor = instance.themeColor
  const themeLuminance = themeColor ? getThemeLuminance(themeColor) : null
  const isDarkTheme = themeLuminance !== null && themeLuminance < 0.42

  // Compute styles based on whether we have a theme color
  // The row lies on the composer, which is brighter than the page, so tint the composer and not the page color.
  const backgroundStyle = themeColor
    ? { backgroundColor: themeColor }
    : { backgroundColor: 'color-mix(in srgb, var(--accent) 15%, transparent)' }

  const textColorClass = themeColor
    ? (isDarkTheme ? 'text-white/90' : 'text-black/80')
    : ''

  const [faviconFailed, setFaviconFailed] = React.useState(false)

  React.useEffect(() => {
    setFaviconFailed(false)
  }, [instance.favicon])

  return (
    <motion.button
      type="button"
      data-testid={testId}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.15 }}
      className={cn(
        "relative flex w-full items-center justify-center gap-2 px-3 py-1.5",
        "cursor-pointer",
        "transition-[background-color] duration-200",
        textColorClass,
      )}
      style={{
        ...backgroundStyle,
      } as React.CSSProperties}
      onClick={onClick}
    >
      {/* Accent gradient loading line at top of banner */}
      {instance.agentControlActive && <div className="absolute top-0 left-0 right-0 h-[2px] z-10 overflow-hidden">
        <div
          className="h-full w-full animate-shimmer-loading"
          style={{
            background: 'linear-gradient(90deg, transparent 0%, var(--accent) 50%, transparent 100%)',
          }}
        />
      </div>}

      <span className={`shrink-0 flex items-center justify-center ${isDarkTheme ? 'h-4 w-4' : 'h-3.5 w-3.5'}`}>
        {instance.isLoading ? (
          <Spinner className="text-[10px] leading-none" />
        ) : instance.favicon && !faviconFailed ? (
          isDarkTheme ? (
            <span className="inline-flex h-4 w-4 items-center justify-center rounded-[4px] bg-white/90 p-[1px] leading-none">
              <img
                src={instance.favicon}
                alt=""
                className="h-3.5 w-3.5 aspect-square rounded-none object-cover block"
                onError={() => setFaviconFailed(true)}
              />
            </span>
          ) : (
            <img
              src={instance.favicon}
              alt=""
              className="h-3.5 w-3.5 rounded-sm block"
              onError={() => setFaviconFailed(true)}
            />
          )
        ) : (
          <Globe className="h-3.5 w-3.5" />
        )}
      </span>
      <span className={cn("text-sm font-medium truncate", !testId && "max-w-[200px]")}>
        {label}
      </span>
    </motion.button>
  )
}
