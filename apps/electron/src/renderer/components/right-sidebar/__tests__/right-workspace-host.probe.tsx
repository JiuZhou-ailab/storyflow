// input: Real React runtime in Electron Chromium
// output: Interactive RightWorkspaceSplitHost + NovelDocumentTabStrip harness for full-view, drag-collapse, and narrow-window yield testing
// pos: Electron E2E probe for issue #369 items 2 and 3

import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { Provider, createStore } from 'jotai'
import { setupI18n } from '@craft-agent/shared/i18n'
import { initReactI18next } from 'react-i18next'
import { TooltipProvider } from '@craft-agent/ui/tooltip'
import { RightWorkspaceSplitHost } from '../RightWorkspaceSplitHost'
import { NovelDocumentTabStrip } from '../../writing/NovelDocumentTabStrip'
import { closeActiveRightWorkspaceTab } from '@/lib/right-workspace-tab-close'
import type { NovelWorkspaceFile } from '@/lib/writing-workspace'
import '@/index.css'

const i18n = setupI18n([initReactI18next])
void i18n.changeLanguage('zh-Hans')

const SAMPLE_FILES: NovelWorkspaceFile[] = Array.from({ length: 12 }, (_, idx) => ({
  path: `/book/story/chapters/chapter-${String(idx + 1).padStart(2, '0')}.md`,
  relativePath: `story/chapters/chapter-${String(idx + 1).padStart(2, '0')}.md`,
}))

function KeepAliveBodyProbe({ activePath }: { activePath: string | null }) {
  const [localCounter, setLocalCounter] = React.useState(0)

  React.useEffect(() => {
    const w = window as unknown as { __rightBodyMountCount?: number }
    w.__rightBodyMountCount = (w.__rightBodyMountCount ?? 0) + 1
  }, [])

  return (
    <div className="flex h-full flex-col p-6">
      <h1 className="text-base font-semibold">{activePath ?? '未选择文档'}</h1>
      <p className="mt-3 text-sm leading-6 text-foreground/80">
        右侧工作台支持一键铺满主区沉浸写作，顶部保留「返回对话」入口与还原按钮，可进可退。
      </p>
      <div className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
        <button
          type="button"
          data-testid="probe-stateful-inc"
          onClick={() => setLocalCounter((c) => c + 1)}
          className="rounded border border-foreground/15 px-2 py-1 text-foreground hover:bg-foreground/[0.05]"
        >
          局部状态 +1
        </button>
        <span data-testid="probe-stateful-count">{localCounter}</span>
      </div>
    </div>
  )
}

function ProbeApp() {
  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null
  const widthModel = params?.get('widthModel') === 'outer-total' ? 'outer-total' : 'split-sum'
  const parsedWidth = Number(params?.get('defaultWidth') || '')
  const defaultRightPaneWidth = Number.isFinite(parsedWidth) && parsedWidth > 0 ? parsedWidth : 460
  const [files, setFiles] = React.useState<NovelWorkspaceFile[]>(SAMPLE_FILES)
  const [activePath, setActivePath] = React.useState<string | null>(SAMPLE_FILES[9]!.path)
  const [dirtyPaths] = React.useState<ReadonlySet<string>>(
    () => new Set([SAMPLE_FILES[2]!.path, SAMPLE_FILES[9]!.path]),
  )

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'w') {
        event.preventDefault()
        void closeActiveRightWorkspaceTab()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [])

  return (
    <div className="h-screen w-screen bg-background text-foreground">
      <RightWorkspaceSplitHost
        widthModel={widthModel}
        defaultRightPaneWidth={defaultRightPaneWidth}
        defaultDirectoryWidth={220}
        chatSlot={(
          <div className="flex h-full flex-col justify-between p-6">
            <div>
              <div className="text-xs font-medium text-muted-foreground">对话区（主区左侧）</div>
              <h2 className="mt-2 text-base font-semibold">长篇小说创作协作</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                窗口变窄时优先保护对话区最低宽度：先收目录 → 再缩右栏 → 最后收起右栏。
              </p>
            </div>
            <div className="rounded-lg border border-foreground/[0.08] bg-foreground/[0.025] p-3 text-xs text-muted-foreground">
              输入消息或让 AI 续写下一章…
            </div>
          </div>
        )}
        directoryContent={(
          <div className="p-3 text-xs">
            <div className="mb-2 font-medium text-muted-foreground">项目目录（已左置）</div>
            {SAMPLE_FILES.map((file) => (
              <button
                key={file.path}
                type="button"
                onClick={() => setActivePath(file.path)}
                className="block w-full truncate rounded px-2 py-1 text-left hover:bg-foreground/[0.05]"
              >
                {file.relativePath}
              </button>
            ))}
          </div>
        )}
        rightHeader={(ctx) => (
          <NovelDocumentTabStrip
            files={files}
            activePath={activePath}
            dirtyPaths={dirtyPaths}
            visible={ctx.layout.rightPaneVisible}
            onActivate={(file) => setActivePath(file.path)}
            onClose={(path) => {
              setFiles((prev) => {
                const next = prev.filter((item) => item.path !== path)
                if (activePath === path) setActivePath(next.at(-1)?.path ?? null)
                return next
              })
            }}
            onReorder={(nextPaths) => {
              setFiles((prev) => {
                const map = new Map(prev.map((item) => [item.path, item]))
                return nextPaths.map((p) => map.get(p)!).filter(Boolean)
              })
            }}
            onCloseOthers={(keepPath) => {
              setFiles((prev) => prev.filter((item) => item.path === keepPath))
              setActivePath(keepPath)
            }}
            onCloseAll={() => {
              setFiles([])
              setActivePath(null)
            }}
            maximized={ctx.isMaximized}
            onToggleMaximize={ctx.toggleFullView}
            onReturnToChat={ctx.exitFullView}
          />
        )}
        rightContent={<KeepAliveBodyProbe activePath={activePath} />}
      />
    </div>
  )
}

const store = createStore()
const container = document.getElementById('root')!
try {
  createRoot(container).render(
    <Provider store={store}>
      <TooltipProvider delayDuration={0}>
        <ProbeApp />
      </TooltipProvider>
    </Provider>,
  )
  ;(window as unknown as { __rightHostReady?: boolean }).__rightHostReady = true
} catch (err) {
  ;(window as unknown as { __rightHostError?: string }).__rightHostError = String(err)
}
