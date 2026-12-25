// input: Electron preload API and renderer startup container
// output: React root that mounts the workspace app with one application-wide update controller
// pos: Renderer entrypoint for the desktop application

import React from 'react'
import ReactDOM from 'react-dom/client'
import { Provider as JotaiProvider, useAtomValue } from 'jotai'
import { ThemeProvider } from './context/ThemeContext'
import { windowWorkspaceIdAtom } from './atoms/sessions'
import { Toaster } from '@/components/ui/sonner'
import { UpdateCheckerProvider } from '@/hooks/useUpdateChecker'
import { setupI18nLazy } from '@craft-agent/shared/i18n/lazy'
import { initReactI18next } from 'react-i18next'
import { useTranslation } from 'react-i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import { getDefaultColorThemeForPlatform, rendererPlatform } from '@/lib/platform'
import type { ClientAuthState } from '../shared/types'
import './index.css'

const App = React.lazy(() => import('./App'))
const ClientSignInForm = React.lazy(async () => {
  const module = await import('@/components/auth/ClientSignInForm')
  return { default: module.ClientSignInForm }
})

document.documentElement.dataset.platform = rendererPlatform

/**
 * Minimal fallback UI shown when the entire React tree crashes.
 */
function CrashFallback() {
  const { t } = useTranslation()

  return (
    <div
      data-testid="root-crash-fallback"
      className="flex flex-col items-center justify-center h-screen font-sans text-foreground/50 gap-3"
    >
      <p className="text-base font-medium">{t('errors.somethingWentWrong')}</p>
      <button
        onClick={() => window.location.reload()}
        className="mt-2 px-4 py-1.5 rounded-md bg-background shadow-minimal text-[13px] text-foreground/70 cursor-pointer"
      >
        {t('common.reload')}
      </button>
    </div>
  )
}

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { crashed: boolean }
> {
  state = { crashed: false }

  static getDerivedStateFromError() {
    return { crashed: true }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[renderer] Root React tree crashed', error, info.componentStack)
    // Forward the crash to main.log so the exact throwing component can be
    // recovered after the fact — the fallback UI itself gives no clue.
    window.electronAPI?.reportRendererCrash?.({
      error: error?.message ?? String(error),
      stack: error?.stack,
      componentStack: info.componentStack ?? undefined,
    })
  }

  render() {
    return this.state.crashed ? <CrashFallback /> : this.props.children
  }
}

function AppLoadingFallback() {
  return (
    <div className="flex h-screen items-center justify-center text-sm text-muted-foreground">
      正在打开工作区
    </div>
  )
}

function ClientAuthBootstrap({ children }: { children: React.ReactNode }) {
  const [state, setState] = React.useState<ClientAuthState | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  const { t, i18n } = useTranslation()
  const retry = React.useRef<() => void>(() => {})

  React.useEffect(() => {
    let generation = 0
    let timer: number | undefined
    const accept = (nextState: ClientAuthState) => {
      generation++
      window.clearTimeout(timer)
      setLoadError(null)
      setState(nextState)
    }

    const load = async () => {
      const attempt = ++generation
      setLoadError(null)
      if (!window.electronAPI?.getClientAuthState) {
        setLoadError('客户端鉴权不可用')
        return
      }
      timer = window.setTimeout(() => {
        if (attempt !== generation) return
        generation++
        setLoadError(i18n.t('auth.initializationTimeout'))
      }, 5000)
      try {
        const nextState = await window.electronAPI.getClientAuthState()
        if (attempt === generation) accept(nextState)
      } catch (error) {
        if (attempt !== generation) return
        window.clearTimeout(timer)
        setLoadError(error instanceof Error ? error.message : String(error))
      }
    }
    retry.current = load
    void load()
    const unsubscribe = window.electronAPI?.onClientAuthStateChanged?.(accept)
    return () => {
      generation++
      window.clearTimeout(timer)
      unsubscribe?.()
    }
  }, [i18n])

  const gateActive = loadError != null || !state || (state.required && !state.authenticated)
  React.useEffect(() => {
    if (!gateActive) return
    return window.electronAPI?.onCloseRequested?.(() => {
      window.electronAPI.confirmCloseWindow?.()
    })
  }, [gateActive])

  if (loadError !== null) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 px-6 text-sm">
        <p role="alert" className="max-w-md break-words text-center text-destructive">
          {t('auth.initializationFailed', { error: loadError })}
        </p>
        <button
          type="button"
          className="cursor-pointer rounded-md bg-background px-4 py-1.5 text-foreground shadow-minimal hover:bg-foreground/5"
          onClick={() => retry.current()}
        >
          {t('common.retry')}
        </button>
      </div>
    )
  }
  if (!state) return <AppLoadingFallback />
  if (!state.required || state.authenticated) return <>{children}</>
  if (!state.configured) {
    return (
      <div className="flex h-screen items-center justify-center px-6 text-sm text-destructive">
        客户端鉴权已启用，但没有可用的登录配置。
      </div>
    )
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-6 py-12">
      <React.Suspense fallback={<AppLoadingFallback />}>
        <ClientSignInForm
          emailPasswordEnabled={state.emailPasswordEnabled}
          emailSignUpEnabled={state.emailSignUpEnabled}
          feishuLoginEnabled={state.feishuLoginEnabled}
          usernameLoginEnabled={state.usernameLoginEnabled === true}
          onSignedIn={async () => setState(await window.electronAPI.getClientAuthState())}
        />
      </React.Suspense>
    </div>
  )
}

/**
 * Root component - loads workspace ID for theme context and renders App
 * App.tsx handles window mode detection internally (main vs tab-content)
 */
function Root() {
  // Shared atom — written by App on init & workspace switch, read here for ThemeProvider
  const workspaceId = useAtomValue(windowWorkspaceIdAtom)

  return (
    <ThemeProvider
      activeWorkspaceId={workspaceId}
      defaultColorTheme={getDefaultColorThemeForPlatform(rendererPlatform)}
    >
      <UpdateCheckerProvider>
        <ClientAuthBootstrap>
          <React.Suspense fallback={<AppLoadingFallback />}>
            <App />
          </React.Suspense>
        </ClientAuthBootstrap>
        <Toaster />
      </UpdateCheckerProvider>
    </ThemeProvider>
  )
}

async function startRenderer() {
  const runtimeI18n = await setupI18nLazy([LanguageDetector, initReactI18next])
  // The agent and title generator run in Electron's main process. Synchronize
  // the renderer's detected persisted locale before the first session starts.
  await window.electronAPI?.changeLanguage?.(
    runtimeI18n.resolvedLanguage ?? runtimeI18n.language ?? 'en',
  )
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <RootErrorBoundary>
        <JotaiProvider>
          <Root />
        </JotaiProvider>
      </RootErrorBoundary>
    </React.StrictMode>
  )
}

void startRenderer()
