// Keep this component mounted above session-specific routes. The shell controls
// visibility and can respond to browser_open / browser_hide via onVisibilityChange.
import { useEffect, useRef, useState } from 'react'
import { ExternalLink, FolderDown, Globe, LoaderCircle, MessageSquareDashed, Plus, X } from 'lucide-react'
import { useAtomValue, useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { BrowserControls } from '@craft-agent/ui'
import { formatWebSourceLink } from '@craft-agent/shared/browser/web-quote'
import { PAGE_MOVED, PAGE_SENSITIVE, SIDEBAR_BROWSER_PARTITION, type SidebarCommand } from '../../../shared/sidebar-browser'
import type { GuestRegion, ViewportRect } from '../../../shared/sidebar-guest'
import { RegionAnnotator } from '../annotation/RegionAnnotator'
import { documentErrorMessage } from '../files/TextDocument'
import { markBrowserPageUnseenAtom, unseenBrowserPageSessionsAtom } from '@/atoms/browser-pane'
import { getHostname } from './utils'
import type { WebPageActions, WebSelection } from './web-page-actions'
import { WebSelectionBar } from './WebSelectionBar'

export interface SidebarBrowserProps {
  sessionId: string | null
  visible: boolean
  onVisibilityChange?: (sessionId: string, visible: boolean) => void
  actions: WebPageActions
}

export function SidebarBrowser({ sessionId, visible, onVisibilityChange, actions }: SidebarBrowserProps) {
  const sessionsRef = useRef<string[]>([])
  const unseen = useAtomValue(unseenBrowserPageSessionsAtom)
  const markUnseen = useSetAtom(markBrowserPageUnseenAtom)
  // AI also needs the page when there is no room to show it.
  if (sessionId && (visible || unseen.has(sessionId)) && !sessionsRef.current.includes(sessionId)) {
    sessionsRef.current = [...sessionsRef.current, sessionId]
  }
  useEffect(() => {
    if (visible && sessionId) markUnseen(sessionId, false)
  }, [visible, sessionId, unseen, markUnseen])

  return sessionsRef.current.map(id => (
    <SessionTabs key={id} sessionId={id} visible={visible && sessionId === id} onVisibilityChange={onVisibilityChange} actions={actions} />
  ))
}

function newTab(url = 'about:blank') {
  return { key: crypto.randomUUID(), url, title: '' }
}

type Tab = ReturnType<typeof newTab>
type SessionProps = SidebarBrowserProps & { sessionId: string }

function SessionTabs({ sessionId, visible, onVisibilityChange, actions }: SessionProps) {
  const { t } = useTranslation()
  const [tabs, setTabs] = useState(() => [newTab()])
  const [current, select] = useState(tabs[0]!.key)
  function open(url?: string) {
    const tab = newTab(url)
    setTabs(prev => [...prev, tab])
    select(tab.key)
  }
  function close(tab: Tab) {
    const remaining = tabs.filter(item => item !== tab)
    if (!remaining.length) remaining.push(newTab())
    setTabs(remaining)
    if (current === tab.key) select(remaining[Math.min(tabs.indexOf(tab), remaining.length - 1)]!.key)
  }

  return (
    <section className="h-full min-w-0 flex-col bg-background" style={{ display: visible ? 'flex' : 'contents' }}>
      <div style={{ display: visible ? 'flex' : 'none' }} className="flex items-center border-b border-foreground/10 bg-foreground/[0.03] px-1 pt-1">
        <div className="flex min-w-0 overflow-x-auto">
          {tabs.map(tab => (
            <div key={tab.key} className={`flex h-8 min-w-24 max-w-44 items-center gap-1 rounded-t-lg px-2 text-xs ${current === tab.key ? 'bg-background' : 'text-muted-foreground'}`}>
              <button type="button" aria-pressed={current === tab.key} onClick={() => select(tab.key)} className="flex min-w-0 flex-1 items-center gap-1.5">
                <Globe size={13} className="shrink-0" />
                <span className="truncate">{tab.title || t('browser.newTab')}</span>
              </button>
              <button type="button" aria-label={t('common.close')} onClick={() => close(tab)} className="rounded p-1 hover:bg-foreground/10"><X size={12} /></button>
            </div>
          ))}
        </div>
        <button type="button" title={t('browser.newTab')} className="m-1 rounded p-1 hover:bg-foreground/10" onClick={() => open()}><Plus size={15} /></button>
      </div>
      {tabs.map(tab => (
        <GuestPage key={tab.key} sessionId={sessionId} visible={visible} selected={current === tab.key} actions={actions}
          initialUrl={tab.url} onTitle={title => setTabs(items => items.map(item => item.key === tab.key ? { ...item, title } : item))}
          onPopup={open} onClose={() => close(tab)} onVisibility={show => {
            if (show) select(tab.key)
            if (show || current === tab.key) onVisibilityChange?.(sessionId, show)
          }} />
      ))}
    </section>
  )
}

// React 18 drops boolean custom attributes. Electron requires this attribute to
// route target=_blank through the main process, which denies all native popups.
const guestAttributes: Record<string, string> = { allowpopups: 'true' }

interface PageProps {
  sessionId: string
  visible: boolean
  selected: boolean
  initialUrl: string
  actions: WebPageActions
  onTitle: (title: string) => void
  onPopup: (url: string) => void
  onClose: () => void
  onVisibility: (visible: boolean) => void
}

function GuestPage(props: PageProps) {
  const { t } = useTranslation()
  const view = useRef<HTMLWebViewElement>(null)
  const [id, setId] = useState<number>()
  const [state, setState] = useState({ url: '', loading: false, canGoBack: false, canGoForward: false })
  const [capturing, setCapturing] = useState(false)
  const [size, setSize] = useState({ width: 640, height: 480 })
  const [controlled, setControlled] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [humanTakeover, setHumanTakeover] = useState(false)
  const [awaitingUser, setAwaitingUser] = useState(false)
  const [returnPending, setReturnPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<{ selection: WebSelection; rect: ViewportRect } | null>(null)
  const [annotating, setAnnotating] = useState(false)
  const [saving, setSaving] = useState(false)
  const { sessionId, selected, visible, initialUrl, actions } = props
  const shown = selected && visible
  const latest = useRef(props)
  latest.current = props
  const guest = () => view.current as Electron.WebviewTag
  const source = () => ({ title: guest().getTitle(), url: guest().getURL() })
  /** The bar was used. Leaving the page for it reports the same selection once more. */
  const usedSelection = useRef<string | null>(null)
  // Bumped by every open and by stop, so an earlier command cannot report a load the user moved on from.
  // Electron rejects a load stopped before commit with the generic ERR_FAILED (-2), not ERR_ABORTED.
  const openAttempt = useRef(0)

  useEffect(() => {
    const wc = guest()
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      const { width, height } = entry.contentRect
      if (width && height) setSize({ width, height })
    })
    observer.observe(wc)
    let attached = false
    const ready = () => {
      attached = true
      setId(wc.getWebContentsId())
      update()
    }
    const update = () => {
      if (!attached) return
      const url = wc.getURL() === 'about:blank' ? '' : wc.getURL()
      latest.current.onTitle(url ? wc.getTitle() || getHostname(url) : '')
      setState({ url, loading: wc.isLoading(), canGoBack: wc.canGoBack(), canGoForward: wc.canGoForward() })
    }
    const failed = (event: Event) => {
      const detail = event as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean }
      // Embedded frames fail on their own; ERR_ABORTED (-3) means stopped or replaced by another load.
      if (detail.isMainFrame && detail.errorCode !== -3) {
        const reason = detail.errorDescription?.trim()
        setError(reason
          ? `${reason}${detail.errorCode !== undefined ? ` (${detail.errorCode})` : ''}`
          : t('browser.loadFailed', '无法加载此网页'))
      }
      update()
    }
    const started = () => {
      setError(null)
      update()
    }
    const events = ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']
    wc.addEventListener('dom-ready', ready)
    wc.addEventListener('did-start-loading', started)
    events.filter(name => name !== 'did-start-loading').forEach(name => wc.addEventListener(name, update))
    wc.addEventListener('did-fail-load', failed)
    return () => {
      observer.disconnect()
      wc.removeEventListener('dom-ready', ready)
      wc.removeEventListener('did-start-loading', started)
      events.filter(name => name !== 'did-start-loading').forEach(name => wc.removeEventListener(name, update))
      wc.removeEventListener('did-fail-load', failed)
    }
  }, [])

  useEffect(() => {
    if (!id) return
    void window.sidebarBrowser.command(id, { type: 'sync', sessionId, selected, visible: shown }).catch(error => {
      setError(error instanceof Error ? error.message : t('browser.loadFailed', '无法加载此网页'))
    })
  }, [id, sessionId, selected, shown])

  useEffect(() => {
    if (!id) return
    if (initialUrl !== 'about:blank') command({ type: 'navigate', url: initialUrl })
    return window.sidebarBrowser.subscribe((target, event) => {
      if (target !== id) return
      switch (event.type) {
        case 'popup': return latest.current.onPopup(event.url)
        case 'close': return latest.current.onClose()
        case 'capture': return setCapturing(event.active)
        case 'control':
          setControlled(event.active)
          setStopping(Boolean(event.stopping))
          if (event.active) setAnnotating(false)
          return
        case 'takeover':
          setHumanTakeover(event.active)
          setAwaitingUser(event.awaitingUser)
          return
        case 'return-pending': return setReturnPending(event.active)
        case 'selection': {
          const { selection } = event
          if (selection && selection.text === usedSelection.current) return
          usedSelection.current = null
          setPicked(selection && { selection: { text: selection.text, source: source() }, rect: selection.rect })
          return
        }
        case 'focus': return latest.current.onVisibility(true)
        case 'hide': return latest.current.onVisibility(false)
      }
    })
  }, [id, initialUrl])

  function command(action: SidebarCommand) {
    if (!id) return
    if (action.type === 'navigate') openAttempt.current++
    const attempt = openAttempt.current
    setError(null)
    void window.sidebarBrowser.command(id, action).catch(error => {
      if (attempt === openAttempt.current) setError(error instanceof Error ? error.message : t('browser.loadFailed', '无法加载此网页'))
    })
  }

  async function savePage() {
    if (!id || !actions.savePage) return
    setSaving(true)
    try {
      await actions.savePage(await window.sidebarBrowser.command(id, { type: 'clip' }))
    } catch (error) {
      toast.error(t('browser.pageNotSaved'), { description: documentErrorMessage(t, error instanceof Error ? error.message : String(error)) })
    } finally {
      setSaving(false)
    }
  }

  async function addNote({ rect, position, text }: GuestRegion, comment: string) {
    const page = source()
    const { data, region } = await window.sidebarBrowser.command(id!, { type: 'capture', rect, position })
    actions.annotate({ comment, image: data, region, unit: 'page', text, source: formatWebSourceLink(page) })
  }

  const usable = Boolean(id && state.url)
  return (
    <div className="min-h-0 flex-1 flex-col" style={{ display: shown ? 'flex' : 'contents' }}>
      {shown && (controlled || humanTakeover || returnPending) && (
        <div role="status" className="flex shrink-0 items-center justify-between gap-3 border-b border-accent/30 bg-accent/10 px-3 py-2 text-xs text-foreground">
          <span>{humanTakeover
            ? awaitingUser ? t('browser.awaitingUser') : t('browser.humanTakeoverActive', '已接管网页，AI 工具调用已暂停')
            : returnPending ? t('browser.returnPending')
              : stopping ? t('chat.stopping') : t('browser.aiOperating', 'AI 正在操作此网页')}</span>
          <button
            type="button"
            className="shrink-0 rounded-md border border-foreground/20 px-2 py-1 font-medium hover:bg-foreground/10"
            onClick={() => { void window.sidebarBrowser.command(id!, { type: 'takeover', active: !humanTakeover }) }}
          >
            {humanTakeover ? t('browser.returnControl', '交还 AI') : t('browser.takeover', '人工接管')}
          </button>
        </div>
      )}
      <fieldset hidden={!shown} disabled={(controlled && !humanTakeover) || !id} className="min-w-0">
        <BrowserControls compact {...state} onNavigate={url => command({ type: 'navigate', url })}
          onReload={() => guest().reload()} onStop={() => {
            openAttempt.current++
            guest().stop()
          }}
          onGoBack={() => guest().goBack()} onGoForward={() => guest().goForward()}
          trailingContent={<>
            <button type="button" aria-label={t('annotation.start')} title={t('annotation.start')} aria-pressed={annotating}
              disabled={!usable} onClick={() => setAnnotating(active => !active)}
              className="ml-1 rounded p-1.5 hover:bg-foreground/10 disabled:opacity-40 aria-pressed:bg-foreground/10"><MessageSquareDashed size={15} /></button>
            <button type="button" aria-label={t('browser.savePage')} aria-busy={saving}
              title={t(!actions.savePage ? 'browser.savePageUnavailable' : saving ? 'browser.savingPage' : 'browser.savePage')}
              disabled={!usable || saving || !actions.savePage} onClick={() => { void savePage() }}
              className="rounded p-1.5 hover:bg-foreground/10 disabled:opacity-40">
              {saving ? <LoaderCircle size={15} className="animate-spin" /> : <FolderDown size={15} />}
            </button>
            <button type="button" title={t('sessionMenu.openInNewWindow')} onClick={() => command({ type: 'detach' })}
              className="rounded p-1.5 hover:bg-foreground/10"><ExternalLink size={15} /></button>
          </>} />
      </fieldset>
      {shown && error && (
        <div role="alert" className="flex items-center gap-2 px-3 py-2 text-xs text-destructive">
          <span className="min-w-0 flex-1">{t('browser.loadFailed', '网页加载失败')}: {error}</span>
          <button type="button" className="shrink-0 underline underline-offset-2" onClick={() => {
            setError(null)
            guest().reload()
          }}>
            {t('common.retry', '重试')}
          </button>
        </div>
      )}
      {/* Chromium needs a composited surface for Page.captureScreenshot, and ignores clicks and keys in a page it never drew. */}
      <div className="relative min-h-0 flex-1" ref={element => { if (element) element.inert = !shown || controlled }}
        style={shown ? undefined : capturing || (controlled && selected)
          ? { ...size, position: 'fixed', visibility: 'visible', top: 0, left: 0, opacity: 0.001, pointerEvents: 'none' }
          : { display: 'none' }}>
        <webview ref={view} {...guestAttributes} partition={SIDEBAR_BROWSER_PARTITION} src="about:blank" style={{ width: '100%', height: '100%' }} />
        {shown && !controlled && !annotating && picked && (
          <WebSelectionBar {...picked} surfaceHeight={size.height} actions={actions} onDone={() => {
            usedSelection.current = picked.selection.text
            setPicked(null)
          }} />
        )}
        {shown && !controlled && annotating && (
          <RegionAnnotator<GuestRegion>
            locate={async rect => {
              const region = await window.sidebarBrowser.command(id!, { type: 'locate', rect })
              if (region?.credentials) throw new Error(PAGE_SENSITIVE)
              return region
            }}
            onSubmit={addNote}
            explain={reason => {
              const message = String(reason)
              return t(message.includes(PAGE_MOVED) ? 'annotation.moved'
                : message.includes(PAGE_SENSITIVE) ? 'annotation.sensitive' : 'annotation.failed')
            }}
            onClose={() => setAnnotating(false)}
          />
        )}
        {controlled && <div className="absolute inset-0 border-2 border-accent" />}
      </div>
    </div>
  )
}
