// input: Electron updater events, release manifests, and app quit preparation
// output: Update discovery, retryable install cancellation, download state, and native installer handoff
// pos: Main-process update boundary between Storyflow and electron-updater

/**
 * Auto-update module using electron-updater
 *
 * Handles checking for updates, downloading, and installing via the standard
 * electron-updater library. Updates are served from the public R2 download
 * endpoint using the generic provider (YAML manifests + release assets).
 *
 * Platform behavior:
 * - macOS: Downloads zip, extracts and swaps app bundle atomically
 * - Windows: Downloads NSIS installer, runs silently on quit
 * - Linux: Downloads AppImage, replaces current file
 *
 * All platforms support download-progress events (electron-updater v6.8.0+).
 * quitAndInstall() handles restart natively — no external scripts.
 */

import { autoUpdater, type UpdateInfo as ReleaseInfo } from 'electron-updater'
import * as electron from 'electron'
import { getAppCacheDir } from 'electron-updater/out/AppAdapter'
import * as path from 'path'
import * as fs from 'fs'
import { mainLog } from './logger'
import { getAppVersion } from '@craft-agent/shared/version'
import {
  getDismissedUpdateVersion,
  clearDismissedUpdateVersion,
} from '@craft-agent/shared/config'
import { readJsonFileSync } from '@craft-agent/shared/utils/files'
import { RPC_CHANNELS, type UpdateInfo } from '../shared/types'
import type { EventSink } from '@craft-agent/server-core/transport'

const { app } = electron
const nativeAutoUpdater = Reflect.get(electron, 'autoUpdater') as {
  on(event: 'error', listener: (error: Error) => void): unknown
} | undefined

// electron-builder lowercases extraMetadata.name when generating app-update.yml.
const UPDATE_CACHE = 'storyflow-updater'
const LEGACY_CACHES = ['@craft-agentelectron-updater', 'Storyflow-updater']

// Module state — keeps track of update info for IPC queries
let updateInfo: UpdateInfo = {
  available: false,
  currentVersion: getAppVersion(),
  latestVersion: null,
  downloadState: 'idle',
  downloadProgress: 0,
}

let eventSink: EventSink | null = null

type UpdateInstallPreparation = () => Promise<void>
let prepareForUpdateInstall: UpdateInstallPreparation = async () => {}

export class UpdateInstallCancelledError extends Error {}

// Flag to indicate update is in progress — used to prevent force exit during quitAndInstall
let __isUpdating = false

/**
 * Check if an update installation is in progress.
 * Used by main process to avoid force-quitting during update.
 */
export function isUpdating(): boolean {
  return __isUpdating
}

/**
 * Set the event sink for broadcasting update events to renderer windows
 */
export function setAutoUpdateEventSink(sink: EventSink): void {
  eventSink = sink
}

/**
 * Register the application cleanup that must finish before quitAndInstall.
 */
export function setUpdateInstallPreparation(prepare: UpdateInstallPreparation): void {
  prepareForUpdateInstall = prepare
}

/**
 * Get current update info (called by IPC handler)
 */
export function getUpdateInfo(): UpdateInfo {
  return { ...updateInfo }
}

/**
 * Broadcast update info to all renderer windows.
 * Creates a snapshot to avoid race conditions during broadcast.
 */
function broadcastUpdateInfo(): void {
  if (!eventSink) return

  const snapshot = { ...updateInfo }
  eventSink(RPC_CHANNELS.update.AVAILABLE, { to: 'all' }, snapshot)
}

/**
 * Broadcast download progress to all renderer windows.
 */
function broadcastDownloadProgress(progress: number): void {
  if (!eventSink) return

  eventSink(RPC_CHANNELS.update.DOWNLOAD_PROGRESS, { to: 'all' }, progress)
}

// ─── Configure electron-updater ───────────────────────────────────────────────

// Startup acceptance must keep running the exact package built by the PR.
const updatesDisabled = process.env.CRAFT_DISABLE_AUTO_UPDATE === '1'

// Auto-download updates in the background after detection
autoUpdater.autoDownload = !updatesDisabled

// Install on app quit (if update is downloaded but user hasn't clicked "Restart")
autoUpdater.autoInstallOnAppQuit = !updatesDisabled

// Use the logger for electron-updater internal logging
autoUpdater.logger = {
  info: (msg: unknown) => mainLog.info('[electron-updater]', msg),
  warn: (msg: unknown) => mainLog.warn('[electron-updater]', msg),
  error: (msg: unknown) => mainLog.error('[electron-updater]', msg),
  debug: (msg: unknown) => mainLog.info('[electron-updater:debug]', msg),
}

// ─── Event handlers ───────────────────────────────────────────────────────────

autoUpdater.on('checking-for-update', () => {
  mainLog.info('[auto-update] Checking for updates...')
})

autoUpdater.on('update-available', (info) => {
  mainLog.info(`[auto-update] Update available: ${updateInfo.currentVersion} → ${info.version}`)

  // First, check electron-updater's internal state (most reliable)
  const internalState = checkElectronUpdaterState(info.version)
  if (internalState.ready) {
    mainLog.info(`[auto-update] electron-updater reports download ready`)
    updateInfo = {
      ...updateInfo,
      available: true,
      latestVersion: info.version,
      error: undefined,
      downloadState: 'ready',
      downloadProgress: 100,
    }
    broadcastUpdateInfo()
    return
  }

  // This event runs synchronously before electron-updater starts its download.
  // Only update-downloaded can confirm the archive's hash and installer state.
  if (autoUpdater.autoDownload) reusePendingUpdate(info)

  updateInfo = {
    ...updateInfo,
    available: true,
    latestVersion: info.version,
    error: undefined,
    downloadState: 'downloading',
    downloadProgress: 0,
  }
  broadcastUpdateInfo()
})

autoUpdater.on('update-not-available', (info) => {
  mainLog.info(`[auto-update] Already up to date (${info.version})`)

  updateInfo = {
    ...updateInfo,
    available: false,
    latestVersion: info.version,
    error: undefined,
    downloadState: 'idle',
  }
  broadcastUpdateInfo()
})

autoUpdater.on('download-progress', (progress) => {
  const percent = Math.round(progress.percent)
  updateInfo = { ...updateInfo, downloadProgress: percent }
  broadcastDownloadProgress(percent)
})

autoUpdater.on('update-downloaded', async (info) => {
  mainLog.info(`[auto-update] Update downloaded: v${info.version}`)

  updateInfo = {
    ...updateInfo,
    available: true,
    latestVersion: info.version,
    error: undefined,
    downloadState: 'ready',
    downloadProgress: 100,
  }
  broadcastUpdateInfo()

  // Rebuild menu to show "Install Update..." option
  const { rebuildMenu } = await import('./menu')
  rebuildMenu()
})

function handleUpdateError(error: unknown, nativeDownloadFailure = false): void {
  const message = error instanceof Error && 'code' in error && error.code === 'ERR_UPDATER_NO_FILES_PROVIDED'
    ? '这台电脑没有可用的新版本安装包'
    : error instanceof Error ? error.message : 'Check failed'

  // electron-updater emits an error and then rejects with the same failure.
  if (updateInfo.downloadState === 'error' && updateInfo.error === message) return
  mainLog.error('[auto-update] Error:', error)
  if (updateInfo.downloadState === 'ready' && !nativeDownloadFailure) return

  updateInfo = {
    ...updateInfo,
    downloadState: 'error',
    error: message,
  }
  broadcastUpdateInfo()
}

autoUpdater.on('error', error => handleUpdateError(error))

// On macOS, electron-updater's `update-downloaded` event can precede the
// native Squirrel fetch, verification, and staging. Those failures are emitted
// by Electron's updater after electron-updater's download promise has resolved.
// Keep this listener separate from electron-updater's ordinary check failures.
if (process.platform === 'darwin' && nativeAutoUpdater) {
  nativeAutoUpdater.on('error', error => handleUpdateError(error, true))
}

// ─── Exported API ─────────────────────────────────────────────────────────────

/**
 * Check if electron-updater already has a validated download ready.
 * This uses electron-updater's internal state which is more reliable than file checks.
 */
function checkElectronUpdaterState(expectedVersion?: string): { ready: boolean; version?: string } {
  try {
    // Access electron-updater's internal downloadedUpdateHelper
    // @ts-expect-error - accessing internal API for reliability
    const helper = autoUpdater.downloadedUpdateHelper
    if (helper) {
      mainLog.info(`[auto-update] downloadedUpdateHelper exists, cacheDir: ${helper.cacheDir}`)
      // @ts-expect-error - accessing internal API
      const versionInfo = helper.versionInfo
      if (versionInfo) {
        const version = asNonEmptyString(versionInfo.version)
        if (expectedVersion && version !== expectedVersion) {
          mainLog.info(`[auto-update] Ignoring cached updater state for ${version ?? 'unknown'} while checking ${expectedVersion}`)
          return { ready: false }
        }

        mainLog.info(`[auto-update] electron-updater has validated download: ${JSON.stringify(versionInfo)}`)
        return { ready: true, version }
      }
    }
  } catch (error) {
    mainLog.warn('[auto-update] Error checking electron-updater state:', error)
  }
  return { ready: false }
}

/**
 * Options for checkForUpdates
 */
interface CheckOptions {
  /** If true, automatically start download when update is found (default: true) */
  autoDownload?: boolean
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function updateFileName(value: unknown): string | undefined {
  const text = asNonEmptyString(value)
  if (!text) return undefined

  const withoutQuery = text.split(/[?#]/, 1)[0]
  try {
    return path.basename(new URL(withoutQuery).pathname)
  } catch {
    return path.basename(withoutQuery)
  }
}

/**
 * Let electron-updater validate a previous release's pending package in its
 * normal download flow. Never point it at an old directory: it empties pending
 * on a checksum mismatch. Link only the matching archive, leaving originals in
 * place and avoiding a second copy of a large installer on the main thread.
 */
function reusePendingUpdate(update: ReleaseInfo): void {
  const base = getAppCacheDir()
  const pending = path.join(base, UPDATE_CACHE, 'pending')
  const metadata = path.join(pending, 'update-info.json')
  if (fs.existsSync(metadata)) return

  const files = [...(update.files ?? []), { url: update.path, sha512: update.sha512 }]
  for (const name of LEGACY_CACHES) {
    const legacy = path.join(base, name, 'pending')
    const source = path.join(legacy, 'update-info.json')
    if (!fs.existsSync(source)) continue

    try {
      const info = readJsonFileSync<Record<string, unknown>>(source)
      const fileName = asNonEmptyString(info.fileName)
      if (!fileName || /[\\/]/.test(fileName) || !info.sha512) continue
      if (!files.some(file => file.sha512 === info.sha512 && updateFileName(file.url) === fileName)) continue

      const archive = path.join(legacy, fileName)
      if (!fs.lstatSync(archive).isFile()) continue
      fs.mkdirSync(pending, { recursive: true })
      const destination = path.join(pending, fileName)
      try {
        fs.linkSync(archive, destination)
      } catch (error) {
        // Redirected profiles and some filesystems do not support hard links.
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error
        fs.copyFileSync(archive, destination, fs.constants.COPYFILE_EXCL)
      }
      fs.writeFileSync(metadata, JSON.stringify(info), { flag: 'wx' })
      mainLog.info(`[auto-update] Reusing pending package from ${name}`)
      return
    } catch (error) {
      mainLog.warn('[auto-update] Could not reuse pending package:', error)
    }
  }
}

/**
 * Check for available updates.
 * Returns the current UpdateInfo state after check completes.
 *
 * @param options.autoDownload - If false, only checks without downloading (for manual "Check Now")
 */
export async function checkForUpdates(options: CheckOptions = {}): Promise<UpdateInfo> {
  if (updatesDisabled) return getUpdateInfo()

  const { autoDownload = true } = options

  if (!app.isPackaged) {
    const message = 'Update checks are only available in packaged Storyflow builds.'
    mainLog.warn(`[auto-update] ${message}`)
    updateInfo = {
      ...updateInfo,
      available: false,
      latestVersion: null,
      downloadState: 'error',
      error: message,
    }
    broadcastUpdateInfo()
    return getUpdateInfo()
  }

  // Temporarily override autoDownload for this check if needed
  // (e.g., manual check from settings shouldn't auto-download on metered connections)
  const previousAutoDownload = autoUpdater.autoDownload
  autoUpdater.autoDownload = autoDownload

  try {
    // Check for updates - this returns a promise that resolves with the check result
    const result = await autoUpdater.checkForUpdates()
    // Observe the separate background download before yielding to the event loop.
    // Some download failures do not emit Electron's native error event, so the
    // rejection remains an independent error path even after the update is ready.
    const downloadPromise = result?.downloadPromise
    if (downloadPromise) {
      void downloadPromise.then(
        undefined,
        error => handleUpdateError(error, true),
      )
    }

    // If update is available and was already downloaded, the update-downloaded event
    // should fire. Wait a moment for events to settle before returning.
    if (result?.updateInfo) {
      // Give electron-updater time to fire update-downloaded if file exists
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  } catch (error) {
    handleUpdateError(error)
  } finally {
    // Restore previous autoDownload setting
    autoUpdater.autoDownload = previousAutoDownload
  }

  return getUpdateInfo()
}

/**
 * Install the downloaded update and restart the app.
 * Calls electron-updater's quitAndInstall which handles:
 * - macOS: Extracts zip and swaps app bundle
 * - Windows: Runs NSIS installer silently
 * - Linux: Replaces AppImage file
 * Then relaunches the app automatically.
 */
export async function installUpdate(): Promise<void> {
  if (updatesDisabled) throw new Error('Updates are disabled for this process')

  if (updateInfo.downloadState !== 'ready') {
    throw new Error('No update ready to install')
  }

  mainLog.info('[auto-update] Installing update and restarting...')

  updateInfo = { ...updateInfo, downloadState: 'installing' }
  broadcastUpdateInfo()

  // Clear dismissed version since user is explicitly updating
  clearDismissedUpdateVersion()

  try {
    // quitAndInstall returns void and, with no downloadedUpdateHelper, only
    // emits "error" then leaves the process running. Stop the server only
    // after this session has a validated package, so a cache-only "ready"
    // cannot strand the user with the UI already torn down.
    if (!checkElectronUpdaterState(updateInfo.latestVersion ?? undefined).ready) {
      throw new Error('No validated update file is available to install')
    }

    // Finish Storyflow-owned cleanup while the app is still running. Once
    // quitAndInstall starts, Electron must retain ownership of the quit flow.
    await prepareForUpdateInstall()

    // Set flag only after cleanup so before-quit can pass the native updater
    // handoff through without intercepting or issuing a second quit.
    __isUpdating = true

    // isSilent=false shows the installer UI on Windows if needed (fallback)
    // isForceRunAfter=true ensures the app relaunches after install
    autoUpdater.quitAndInstall(false, true)
  } catch (error) {
    __isUpdating = false
    mainLog.error('[auto-update] quitAndInstall failed:', error)
    updateInfo = {
      ...updateInfo,
      downloadState: error instanceof UpdateInstallCancelledError ? 'ready' : 'error',
    }
    broadcastUpdateInfo()
    throw error
  }
}

/**
 * Result of update check on launch
 */
export interface UpdateOnLaunchResult {
  action: 'none' | 'skipped' | 'ready' | 'downloading'
  reason?: string
  version?: string | null
}

/**
 * Check for updates on app launch.
 * - Checks immediately (no delay)
 * - Respects dismissed version (skips notification but allows manual check)
 * - Auto-downloads if update available
 */
export async function checkForUpdatesOnLaunch(): Promise<UpdateOnLaunchResult> {
  if (updatesDisabled) {
    mainLog.info('[auto-update] Disabled for startup acceptance')
    return { action: 'skipped', reason: 'disabled' }
  }

  mainLog.info('[auto-update] Checking for updates on launch...')

  const info = await checkForUpdates({ autoDownload: true })

  if (!info.available || info.downloadState === 'error') {
    return { action: 'none' }
  }

  // Check if this version was dismissed by user
  const dismissedVersion = getDismissedUpdateVersion()
  if (dismissedVersion === info.latestVersion) {
    mainLog.info(`[auto-update] Update ${info.latestVersion} was dismissed, skipping notification`)
    return { action: 'skipped', reason: 'dismissed', version: info.latestVersion }
  }

  if (info.downloadState === 'ready') {
    return { action: 'ready', version: info.latestVersion }
  }

  // Download in progress — will notify when ready via update-downloaded event
  return { action: 'downloading', version: info.latestVersion }
}
