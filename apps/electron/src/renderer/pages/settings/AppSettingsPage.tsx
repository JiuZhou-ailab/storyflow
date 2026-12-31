// input: User preferences, Electron settings IPC, and updater hook state
// output: App-level settings UI for notifications, network proxy, and updates
// pos: Renderer settings page for global application preferences

/**
 * AppSettingsPage
 *
 * Global app-level settings that apply across all workspaces.
 *
 * Settings:
 * - Notifications
 * - Network (proxy)
 * - About (version, updates, diagnostic bundle)
 *
 * Note: AI settings (connections, model, thinking) have been moved to AiSettingsPage.
 * Note: Appearance settings (theme, font) have been moved to AppearanceSettingsPage.
 */

import { useState, useEffect, useCallback, useMemo } from 'react'
import { useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { diagnosticBundleRequestAtom } from '@/atoms/diagnostic-bundle'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { HeaderMenu } from '@/components/ui/HeaderMenu'
import { routes } from '@/lib/navigate'
import { Spinner } from '@craft-agent/ui'
import type { NetworkProxySettings } from '../../../shared/types'

import {
  SettingsSection,
  SettingsCard,
  SettingsCardFooter,
  SettingsRow,
  SettingsToggle,
  SettingsInput,
} from '@/components/settings'
import { FreeConversationStorageSettings } from './FreeConversationStorageSettings'
import { useUpdateChecker } from '@/hooks/useUpdateChecker'

// ============================================
// Proxy form helpers
// ============================================

interface ProxyFormState {
  enabled: boolean
  httpProxy: string
  httpsProxy: string
  noProxy: string
}

const EMPTY_PROXY_FORM: ProxyFormState = {
  enabled: false,
  httpProxy: '',
  httpsProxy: '',
  noProxy: '',
}

function toProxyFormState(settings?: NetworkProxySettings): ProxyFormState {
  if (!settings) return EMPTY_PROXY_FORM
  return {
    enabled: settings.enabled,
    httpProxy: settings.httpProxy ?? '',
    httpsProxy: settings.httpsProxy ?? '',
    noProxy: settings.noProxy ?? '',
  }
}

function toNetworkProxySettings(form: ProxyFormState): NetworkProxySettings {
  return {
    enabled: form.enabled,
    httpProxy: form.httpProxy.trim() || undefined,
    httpsProxy: form.httpsProxy.trim() || undefined,
    noProxy: form.noProxy.trim() || undefined,
  }
}

function validateProxyUrl(url: string): string | undefined {
  if (!url.trim()) return undefined
  try {
    const parsed = new URL(url.trim())
    if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(parsed.protocol)) {
      return 'proxyErrorProtocol'
    }
    return undefined
  } catch {
    return 'proxyErrorFormat'
  }
}

// ============================================
// Main Component
// ============================================

function useSettingRead<T>(read: () => Promise<T>, apply: (value: T) => void) {
  const { t } = useTranslation()
  const [source] = useState(() => ({ read, apply }))
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  useEffect(() => {
    if (status !== 'loading') return
    let active = true
    void source.read().then(value => {
      if (!active) return
      source.apply(value)
      setStatus('ready')
    }).catch(() => {
      if (active) setStatus('failed')
    })
    return () => { active = false }
  }, [status, source])

  return (label: string, control: React.ReactNode) => status === 'ready' ? control : (
    <SettingsRow label={label}>
      {status === 'loading' ? <Spinner /> : (
        <span role="alert" className="text-sm text-destructive">
          {t('settings.readFailed')}
          <button type="button" className="ms-2 underline" onClick={() => setStatus('loading')}>{t('common.retry')}</button>
        </span>
      )}
    </SettingsRow>
  )
}

export default function AppSettingsPage() {
  const { t } = useTranslation()

  // Notifications state
  const [notificationsEnabled, setNotificationsEnabled] = useState(true)

  // Power state
  const [keepAwakeEnabled, setKeepAwakeEnabled] = useState(false)

  // Tools state
  const [browserToolEnabled, setBrowserToolEnabled] = useState(true)
  const [browserDiagnosticsEnabled, setBrowserDiagnosticsEnabled] = useState(false)

  // Proxy state
  const [proxyForm, setProxyForm] = useState<ProxyFormState>(EMPTY_PROXY_FORM)
  const [savedProxyForm, setSavedProxyForm] = useState<ProxyFormState>(EMPTY_PROXY_FORM)
  const [proxyError, setProxyError] = useState<string | undefined>()
  const [isSavingProxy, setIsSavingProxy] = useState(false)

  // Auto-update state (Check Now / Update Ready only shown in Electron, not WebUI)
  const isElectron = window.electronAPI.getRuntimeEnvironment() === 'electron'
  const updateChecker = useUpdateChecker()
  const exportDiagnosticBundle = useSetAtom(diagnosticBundleRequestAtom)
  const [isCheckingForUpdates, setIsCheckingForUpdates] = useState(false)

  const handleCheckForUpdates = useCallback(async () => {
    setIsCheckingForUpdates(true)
    try {
      await updateChecker.checkForUpdates()
    } finally {
      setIsCheckingForUpdates(false)
    }
  }, [updateChecker])

  const notifications = useSettingRead(() => window.electronAPI.getNotificationsEnabled(), setNotificationsEnabled)
  const power = useSettingRead(() => window.electronAPI.getKeepAwakeWhileRunning(), setKeepAwakeEnabled)
  const browser = useSettingRead(() => window.electronAPI.getBrowserToolEnabled(), setBrowserToolEnabled)
  const browserDiagnostics = useSettingRead(() => window.electronAPI.getBrowserDiagnosticsEnabled(), setBrowserDiagnosticsEnabled)
  const proxy = useSettingRead(() => window.electronAPI.getNetworkProxySettings(), settings => {
    const form = toProxyFormState(settings)
    setProxyForm(form)
    setSavedProxyForm(form)
  })

  const handleNotificationsEnabledChange = useCallback(async (enabled: boolean) => {
    setNotificationsEnabled(enabled)
    await window.electronAPI.setNotificationsEnabled(enabled)
  }, [])

  const handleKeepAwakeEnabledChange = useCallback(async (enabled: boolean) => {
    setKeepAwakeEnabled(enabled)
    await window.electronAPI.setKeepAwakeWhileRunning(enabled)
  }, [])

  const handleBrowserToolEnabledChange = useCallback(async (enabled: boolean) => {
    setBrowserToolEnabled(enabled)
    await window.electronAPI.setBrowserToolEnabled(enabled)
  }, [])

  const handleBrowserDiagnosticsEnabledChange = useCallback(async (enabled: boolean) => {
    setBrowserDiagnosticsEnabled(enabled)
    await window.electronAPI.setBrowserDiagnosticsEnabled(enabled)
  }, [])

  // Proxy handlers
  const isProxyDirty = useMemo(() => {
    return JSON.stringify(proxyForm) !== JSON.stringify(savedProxyForm)
  }, [proxyForm, savedProxyForm])

  const handleSaveProxy = useCallback(async () => {
    if (proxyForm.enabled) {
      const error = validateProxyUrl(proxyForm.httpProxy) || validateProxyUrl(proxyForm.httpsProxy)
      if (error) {
        setProxyError(error)
        return
      }
    }
    setProxyError(undefined)
    setIsSavingProxy(true)
    try {
      const settings = toNetworkProxySettings(proxyForm)
      await window.electronAPI.setNetworkProxySettings(settings)
      // Re-read persisted state to confirm
      const persisted = await window.electronAPI.getNetworkProxySettings()
      const form = toProxyFormState(persisted)
      setProxyForm(current => current === proxyForm ? form : current)
      setSavedProxyForm(form)
    } catch (error) {
      setProxyError(error instanceof Error ? error.message : 'Failed to save')
    } finally {
      setIsSavingProxy(false)
    }
  }, [proxyForm])

  const handleResetProxy = useCallback(() => {
    setProxyForm(savedProxyForm)
    setProxyError(undefined)
  }, [savedProxyForm])

  return (
    <div className="h-full flex flex-col">
      <PanelHeader title={t("settings.app.title")} actions={<HeaderMenu route={routes.view.settings('app')} helpFeature="app-settings" />} />
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-5 max-w-3xl mx-auto">
            <div className="space-y-6">
              {/* Everyday app behavior */}
              <SettingsSection title={t("settings.app.general")}>
                <SettingsCard>
                  {notifications(t("settings.notifications.desktopNotifications"),
                    <SettingsToggle
                      label={t("settings.notifications.desktopNotifications")}
                      description={t("settings.notifications.desktopNotificationsDesc")}
                      checked={notificationsEnabled}
                      onCheckedChange={handleNotificationsEnabledChange}
                    />
                  )}
                  {power(t("settings.power.keepScreenAwake"),
                    <SettingsToggle
                      label={t("settings.power.keepScreenAwake")}
                      description={t("settings.power.keepScreenAwakeDesc")}
                      checked={keepAwakeEnabled}
                      onCheckedChange={handleKeepAwakeEnabledChange}
                    />
                  )}
                  {browser(t("settings.tools.builtInBrowser"),
                    <SettingsToggle
                      label={t("settings.tools.builtInBrowser")}
                      description={t("settings.tools.builtInBrowserDesc")}
                      checked={browserToolEnabled}
                      onCheckedChange={handleBrowserToolEnabledChange}
                    />
                  )}
                  {browserDiagnostics(t("settings.tools.browserDiagnostics"),
                    <SettingsToggle
                      label={t("settings.tools.browserDiagnostics")}
                      description={t("settings.tools.browserDiagnosticsDesc")}
                      checked={browserDiagnosticsEnabled}
                      onCheckedChange={handleBrowserDiagnosticsEnabledChange}
                    />
                  )}
                </SettingsCard>
              </SettingsSection>

              {isElectron && <FreeConversationStorageSettings />}

              {/* Network */}
              <SettingsSection title={t("settings.network.title")}>
                <SettingsCard>
                  {proxy(t("settings.network.httpProxy"),
                    <SettingsToggle
                      label={t("settings.network.httpProxy")}
                      description={t("settings.network.httpProxyDesc")}
                      checked={proxyForm.enabled}
                      onCheckedChange={(enabled) => { setProxyError(undefined); setProxyForm(prev => ({ ...prev, enabled })) }}
                    />
                  )}
                  {proxyForm.enabled && (
                    <>
                      <SettingsInput
                        label={t("settings.network.httpProxyLabel")}
                        value={proxyForm.httpProxy}
                        onChange={(value) => setProxyForm(prev => ({ ...prev, httpProxy: value }))}
                        placeholder={t("settings.network.proxyPlaceholder")}
                        inCard
                      />
                      <SettingsInput
                        label={t("settings.network.httpsProxyLabel")}
                        value={proxyForm.httpsProxy}
                        onChange={(value) => setProxyForm(prev => ({ ...prev, httpsProxy: value }))}
                        placeholder={t("settings.network.proxyPlaceholder")}
                        inCard
                      />
                      <SettingsInput
                        label={t("settings.network.bypassRules")}
                        value={proxyForm.noProxy}
                        onChange={(value) => setProxyForm(prev => ({ ...prev, noProxy: value }))}
                        placeholder={t("settings.network.bypassPlaceholder")}
                        inCard
                      />
                    </>
                  )}
                  {(isProxyDirty || proxyError) && (
                    <SettingsCardFooter>
                      {proxyError && (
                        <span className="text-destructive text-sm mr-auto">{proxyError === 'proxyErrorProtocol' ? t("settings.network.proxyErrorProtocol") : proxyError === 'proxyErrorFormat' ? t("settings.network.proxyErrorFormat") : proxyError}</span>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={handleResetProxy}
                        disabled={!isProxyDirty || isSavingProxy}
                      >
                        {t("common.reset")}
                      </Button>
                      <Button
                        size="sm"
                        onClick={handleSaveProxy}
                        disabled={!isProxyDirty || isSavingProxy}
                      >
                        {isSavingProxy ? (
                          <>
                            <Spinner className="mr-1.5" />
                            {t("common.saving")}
                          </>
                        ) : (
                          t("common.save")
                        )}
                      </Button>
                    </SettingsCardFooter>
                  )}
                </SettingsCard>
              </SettingsSection>

              {/* About */}
              <SettingsSection title={t("settings.about.title")}>
                <SettingsCard>
                  <SettingsRow label={t("settings.about.version")}>
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground">
                        {updateChecker.updateInfo?.currentVersion ?? t("common.loading")}
                      </span>
                      {isElectron && updateChecker.isDownloading && updateChecker.updateInfo?.latestVersion && (
                        <div className="flex items-center gap-2 text-muted-foreground text-sm">
                          <Spinner className="w-3 h-3" />
                          <span>{t("settings.about.downloading", { version: updateChecker.updateInfo.latestVersion, percent: updateChecker.downloadProgress })}</span>
                        </div>
                      )}
                    </div>
                  </SettingsRow>
                  {isElectron && (
                    <SettingsRow label={t("settings.about.checkForUpdates")}>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleCheckForUpdates}
                        disabled={isCheckingForUpdates}
                      >
                        {isCheckingForUpdates ? (
                          <>
                            <Spinner className="mr-1.5" />
                            {t("common.checking")}
                          </>
                        ) : (
                          t("settings.about.checkNow")
                        )}
                      </Button>
                    </SettingsRow>
                  )}
                  {isElectron && updateChecker.updateInfo?.downloadState === 'error' && updateChecker.updateInfo.error && (
                    <SettingsRow label={t("toast.failedToCheckUpdates")}>
                      <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-end">
                        <span className="max-w-md text-sm text-destructive break-words">
                          {updateChecker.updateInfo.error}
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={handleCheckForUpdates}
                          disabled={isCheckingForUpdates}
                        >
                          {isCheckingForUpdates ? (
                            <>
                              <Spinner className="mr-1.5" />
                              {t("common.checking")}
                            </>
                          ) : (
                            t("common.retry")
                          )}
                        </Button>
                      </div>
                    </SettingsRow>
                  )}
                  {isElectron && updateChecker.isReadyToInstall && updateChecker.updateInfo?.latestVersion && (
                    <SettingsRow label={t("settings.about.updateReady")}>
                      <Button
                        size="sm"
                        onClick={updateChecker.installUpdate}
                      >
                        {t("settings.about.restartToUpdate", { version: updateChecker.updateInfo.latestVersion })}
                      </Button>
                    </SettingsRow>
                  )}
                  {isElectron && (
                    <SettingsRow label={t("diagnosticBundle.title")} description={t("diagnosticBundle.settingsDescription")}>
                      <Button variant="outline" size="sm" onClick={() => exportDiagnosticBundle({})}>
                        {t("diagnosticBundle.open")}
                      </Button>
                    </SettingsRow>
                  )}
                </SettingsCard>
              </SettingsSection>
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
