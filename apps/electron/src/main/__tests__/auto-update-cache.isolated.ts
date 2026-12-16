// input: The actual builder configuration, a simulated feed and a temporary cache
// output: Proof that downloads use one directory and only valid old installers are reused
// pos: Exercises the native updater's check → download → ready flow without running an installer

import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Packager } from 'app-builder-lib'
import { AppInfo } from 'app-builder-lib/out/appInfo'
import { NsisUpdater } from 'electron-updater/out/NsisUpdater'

const root = mkdtempSync(join(tmpdir(), 'storyflow-update-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const appUpdateConfigPath = join(root, 'app-update.yml')
const fileName = 'Storyflow-x64.exe'
const contents = 'pending installer'
const sha512 = createHash('sha512').update(contents).digest('base64')

beforeAll(async () => {
  const packager = new Packager({ projectDir: join(import.meta.dir, '../../..') })
  await packager.validateConfig()
  const { updaterCacheDirName } = new AppInfo(packager, null)
  expect(updaterCacheDirName).toBe('storyflow-updater')
  writeFileSync(appUpdateConfigPath, JSON.stringify({ provider: 'generic', url: 'https://example.invalid/', updaterCacheDirName }))
})

mock.module('electron', () => ({ app: { isPackaged: true } }))
mock.module('../logger', () => ({ mainLog: { info() {}, warn() {}, error() {} } }))
mock.module('../menu', () => ({ rebuildMenu() {} }))
mock.module('@craft-agent/shared/version', () => ({ getAppVersion: () => '1.0.0' }))
mock.module('@craft-agent/shared/config', () => ({ getDismissedUpdateVersion: () => null, clearDismissedUpdateVersion() {} }))

test.each(['empty', 'valid', 'corrupt'])('NSIS download with %s legacy cache', async scenario => {
  const baseCachePath = join(root, scenario)
  const updater = new NsisUpdater(null, {
    name: 'Storyflow', version: '1.0.0', isPackaged: true,
    baseCachePath, appUpdateConfigPath, userDataPath: root,
    whenReady: async () => {}, onQuit() {}, quit() {}, relaunch() {},
  })
  const download = mock(async (_url: URL, destination: string) => writeFileSync(destination, contents))
  Object.assign(updater, {
    disableDifferentialDownload: true,
    httpExecutor: {
      request: async () => JSON.stringify({ version: '2.0.0', files: [{ url: fileName, sha512 }] }),
      download,
    },
  })

  const legacy = '@craft-agentelectron-updater'
  const pending = join(baseCachePath, legacy, 'pending')
  const original = scenario === 'valid' ? contents : 'truncated'
  const metadata = JSON.stringify({ fileName, sha512, isAdminRightsRequired: false })
  if (scenario !== 'empty') {
    mkdirSync(pending, { recursive: true })
    writeFileSync(join(pending, fileName), original)
    writeFileSync(join(pending, 'update-info.json'), metadata)
  }

  // Each case starts a new updater session with no in-memory download state.
  mock.module('electron-updater', () => ({ autoUpdater: updater }))
  mock.module('electron-updater/out/AppAdapter', () => ({ getAppCacheDir: () => baseCachePath }))
  const { getUpdateInfo } = await import(`../auto-update.ts?case=${scenario}`) as typeof import('../auto-update')
  const result = await updater.checkForUpdates()
  const installer = join(baseCachePath, 'storyflow-updater', 'pending', fileName)
  expect(await result?.downloadPromise).toEqual([installer])
  expect(download).toHaveBeenCalledTimes(scenario === 'valid' ? 0 : 1)
  expect(readFileSync(installer, 'utf8')).toBe(contents)
  expect(getUpdateInfo().downloadState).toBe('ready')
  if (scenario === 'empty') {
    expect(readdirSync(baseCachePath)).toEqual(['storyflow-updater'])
  } else {
    expect(readFileSync(join(pending, fileName), 'utf8')).toBe(original)
    expect(readFileSync(join(pending, 'update-info.json'), 'utf8')).toBe(metadata)
    expect(readdirSync(baseCachePath).sort()).toEqual([legacy, 'storyflow-updater'])
  }
})
