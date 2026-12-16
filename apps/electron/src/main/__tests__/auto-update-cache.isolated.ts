// input: The actual builder configuration, a simulated feed and a temporary cache
// output: Proof that electron-updater validates old installers without a second download
// pos: Exercises the native updater's check → download → ready flow without running an installer

import { afterAll, expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Packager } from 'app-builder-lib'
import { AppInfo } from 'app-builder-lib/out/appInfo'
import { NsisUpdater } from 'electron-updater/out/NsisUpdater'

const root = mkdtempSync(join(tmpdir(), 'storyflow-update-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const baseCachePath = join(root, 'cache')
const appUpdateConfigPath = join(root, 'app-update.yml')
const updater = new NsisUpdater(null, {
  name: 'Storyflow', version: '1.0.0', isPackaged: true,
  baseCachePath, appUpdateConfigPath, userDataPath: root,
  whenReady: async () => {}, onQuit() {}, quit() {}, relaunch() {},
})
const fileName = 'Storyflow-x64.exe'
const contents = 'pending installer'
const sha512 = createHash('sha512').update(contents).digest('base64')
const download = mock(async (_url: URL, destination: string) => writeFileSync(destination, contents))
Object.assign(updater, {
  disableDifferentialDownload: true,
  httpExecutor: {
    request: async () => JSON.stringify({ version: '2.0.0', files: [{ url: fileName, sha512 }] }),
    download,
  },
})

mock.module('electron-updater', () => ({ autoUpdater: updater }))
mock.module('electron-updater/out/AppAdapter', () => ({ getAppCacheDir: () => baseCachePath }))
mock.module('electron', () => ({ app: { isPackaged: true } }))
mock.module('../logger', () => ({ mainLog: { info() {}, warn() {}, error() {} } }))
mock.module('../menu', () => ({ rebuildMenu() {} }))
mock.module('@craft-agent/shared/version', () => ({ getAppVersion: () => '1.0.0' }))
mock.module('@craft-agent/shared/config', () => ({ getDismissedUpdateVersion: () => null, clearDismissedUpdateVersion() {} }))

test('a pending NSIS update survives the package rename and is validated without a download', async () => {
  const packager = new Packager({ projectDir: join(import.meta.dir, '../../..') })
  await packager.validateConfig()
  const { updaterCacheDirName } = new AppInfo(packager, null)
  expect(updaterCacheDirName).toBe('storyflow-updater')
  writeFileSync(appUpdateConfigPath, JSON.stringify({ provider: 'generic', url: 'https://example.invalid/', updaterCacheDirName }))

  const pending = join(baseCachePath, '@craft-agentelectron-updater', 'pending')
  const metadata = JSON.stringify({ fileName, sha512, isAdminRightsRequired: false })
  mkdirSync(pending, { recursive: true })
  writeFileSync(join(pending, fileName), contents)
  writeFileSync(join(pending, 'update-info.json'), metadata)

  const { getUpdateInfo } = await import('../auto-update')
  const result = await updater.checkForUpdates()
  const files = await result?.downloadPromise
  expect(files).toEqual([join(baseCachePath, updaterCacheDirName, 'pending', fileName)])
  expect(download).not.toHaveBeenCalled()
  expect(getUpdateInfo().downloadState).toBe('ready')
  expect(readFileSync(join(pending, fileName), 'utf8')).toBe(contents)
  expect(readFileSync(join(pending, 'update-info.json'), 'utf8')).toBe(metadata)
  expect(readdirSync(baseCachePath).sort()).toEqual(['@craft-agentelectron-updater', updaterCacheDirName])
})
