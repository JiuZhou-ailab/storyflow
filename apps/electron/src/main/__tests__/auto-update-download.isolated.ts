// input: Locked MacUpdater, arm64-only feed and simulated Mac architecture probes
// output: Launch and manual check results for failed background downloads
// pos: Exercises the updater's error event and rejected download promise together

import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MacUpdater } from 'electron-updater/out/MacUpdater'
import { getManualUpdateCheckDialog } from '../manual-update-check'

const root = mkdtempSync(join(tmpdir(), 'storyflow-mac-update-'))
const appUpdateConfigPath = join(root, 'app-update.yml')
writeFileSync(appUpdateConfigPath, JSON.stringify({
  provider: 'generic', url: 'https://example.invalid/', updaterCacheDirName: 'storyflow-updater',
}))
const arch = process.arch
afterAll(() => {
  probe.mockRestore()
  Object.defineProperty(process, 'arch', { value: arch })
  rmSync(root, { recursive: true, force: true })
})

let rosetta = false
let setupCount = 0
const probes: { execFileSync(cmd: string): string | Buffer } = childProcess
const probe = spyOn(probes, 'execFileSync').mockImplementation((cmd: string) =>
  cmd === 'sysctl' && rosetta ? 'sysctl.proc_translated: 1' : '')
mock.module('electron', () => ({ app: { isPackaged: true }, autoUpdater: new EventEmitter() }))
mock.module('electron-updater/out/AppAdapter', () => ({ getAppCacheDir: () => root }))
mock.module('../menu', () => ({ rebuildMenu() {} }))
mock.module('../logger', () => ({ mainLog: { info() {}, warn() {}, error() {} } }))
mock.module('@craft-agent/shared/version', () => ({ getAppVersion: () => '1.0.0' }))
mock.module('@craft-agent/shared/config', () => ({ getDismissedUpdateVersion: () => null, clearDismissedUpdateVersion() {} }))

async function setup(cpu: 'intel' | 'apple' | 'rosetta', download: (url: URL) => Promise<void>) {
  Object.defineProperty(process, 'arch', { value: cpu === 'apple' ? 'arm64' : 'x64' })
  rosetta = cpu === 'rosetta'
  const updater = new MacUpdater(undefined, {
    name: 'Storyflow', version: '1.0.0', isPackaged: true,
    baseCachePath: root, appUpdateConfigPath, userDataPath: root,
    whenReady: async () => {}, onQuit() {}, quit() {}, relaunch() {},
  })
  Object.assign(updater, {
    httpExecutor: {
      request: async () => JSON.stringify({ version: '2.0.0', files: [{ url: 'Storyflow-arm64.zip', sha512: 'hash' }] }),
      download,
    },
  })
  mock.module('electron-updater', () => ({ autoUpdater: updater }))
  const updates = await import(`../auto-update.ts?cpu=${cpu}-${++setupCount}`) as typeof import('../auto-update')
  return { updates, updater }
}

test('Intel launch survives an immediate missing package rejection and manual check explains it', async () => {
  const download = mock(async () => {})
  const { updates, updater } = await setup('intel', download)
  const launch = await updates.checkForUpdatesOnLaunch()
  expect(launch.action).toBe('none')
  expect(updates.getUpdateInfo().downloadState).toBe('error')
  const info = await updates.checkForUpdates()
  expect(info.downloadState).toBe('error')
  expect(getManualUpdateCheckDialog(info)?.detail).toBe('这台电脑没有可用的新版本安装包')
  expect(download).not.toHaveBeenCalled()

  updater.emit('update-downloaded', {
    version: '2.0.0', downloadedFile: 'cached.zip', files: [],
    path: 'cached.zip', sha512: 'hash', releaseDate: '2026-05-29',
  })
  updater.emit('error', new Error('late download failure'))
  expect(updates.getUpdateInfo().downloadState).toBe('ready')
})

test.each(['apple', 'rosetta'] as const)('%s selects arm64 and handles rejection after launch', async cpu => {
  const failure = cpu === 'apple' ? 'net::ERR_INTERNET_DISCONNECTED' : 'sha512 checksum mismatch'
  const pending = Promise.withResolvers<void>()
  const download = mock((_url: URL) => pending.promise)
  const { updates, updater } = await setup(cpu, download)
  expect((await updates.checkForUpdatesOnLaunch()).action).toBe('downloading')
  expect(download.mock.calls[0]?.[0].pathname).toBe('/Storyflow-arm64.zip')
  const failed = new Promise<void>(resolve => updater.once('error', () => resolve()))
  pending.reject(new Error(failure))
  await failed
  await new Promise(resolve => setImmediate(resolve))
  expect(updates.getUpdateInfo()).toMatchObject({ downloadState: 'error', error: failure })
})

test('native error event after ready changes ready to error', async () => {
  const pending = Promise.withResolvers<void>()
  const { updates, updater } = await setup('apple', () => pending.promise)
  expect((await updates.checkForUpdatesOnLaunch()).action).toBe('downloading')

  updater.emit('update-downloaded', {
    version: '2.0.0', downloadedFile: 'cached.zip', files: [],
    path: 'cached.zip', sha512: 'hash', releaseDate: '2026-05-29',
  })
  updater.emit('error', new Error('Cannot update while running on a read-only volume'))

  expect(updates.getUpdateInfo()).toMatchObject({
    downloadState: 'error', error: 'Cannot update while running on a read-only volume',
  })
  pending.resolve()
})
