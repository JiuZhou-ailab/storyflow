import React, { useCallback } from 'react'
import { initReactI18next, useTranslation } from 'react-i18next'
import ReactDOM from 'react-dom/client'
import { setupI18n } from '@craft-agent/shared/i18n'
import { BrowserEmptyStateCard } from '@craft-agent/ui'
import { routes } from '../shared/routes'
import { EMPTY_STATE_PROMPT_SAMPLES } from './components/browser/empty-state-prompts'
import './index.css'

// Like the toolbar, this page cannot read the language saved by the main window. It has no preload API either,
// because it shares its web view with websites, so the main process calls this function.
const i18n = setupI18n([initReactI18next])
declare global {
  interface Window { setAppLanguage?: (language: string) => void }
}
window.setAppLanguage = language => { void i18n.changeLanguage(language) }

function BrowserEmptyStateApp() {
  const { t } = useTranslation()
  const handlePromptSelect = useCallback(async (fullPrompt: string) => {
    const route = routes.action.newSession({ input: fullPrompt, send: true })
    const token = String(Date.now())

    try {
      if (window.electronAPI?.browserPane?.emptyStateLaunch) {
        await window.electronAPI.browserPane.emptyStateLaunch({ route, token })
        return
      }
    } catch {
      // Fallback to hash-signaling below if IPC route fails for any reason.
    }

    const launchParams = new URLSearchParams({ route, ts: token })
    window.location.hash = `launch=${launchParams.toString()}`
  }, [])

  return (
    <div className="h-screen w-screen bg-foreground-2 overflow-hidden">
      <div className="h-full w-full bg-background overflow-auto">
        <BrowserEmptyStateCard
          title={t("browser.readyTitle")}
          description={t("browser.readyDescription")}
          prompts={EMPTY_STATE_PROMPT_SAMPLES}
          showExamplePrompts={true}
          showSafetyHint={true}
          onPromptSelect={(sample) => handlePromptSelect(sample.full)}
        />
      </div>
    </div>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserEmptyStateApp />
  </React.StrictMode>,
)
