// input: A plain bun test run, with a temporary directory standing in for the user's home
// output: Proof that neither the tests nor their child processes write that home
// pos: Regression check for tests rewriting the developer's ~/.craft-agent

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const WRITER = join(import.meta.dir, 'fixtures/home-writer.ts')

let userHome: string
beforeEach(() => { userHome = realpathSync(mkdtempSync(join(tmpdir(), 'storyflow-user-home-'))) })
afterEach(() => { rmSync(userHome, { recursive: true, force: true }) })

for (const directory of ['.', 'packages/shared']) {
  test(`bun test in ${directory} leaves the user's home alone and removes its own`, () => {
    const cwd = join(ROOT, directory)
    const result = Bun.spawnSync([process.execPath, 'test', `./${relative(cwd, WRITER).replaceAll('\\', '/')}`], {
      cwd,
      env: { ...process.env, HOME: userHome, USERPROFILE: userHome, CRAFT_CONFIG_DIR: join(userHome, '.craft-agent') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const output = `${result.stdout}${result.stderr}`
    expect(result.exitCode, output).toBe(1)
    expect(output).toContain('1 pass')
    expect(output).toContain('1 fail')

    const report = JSON.parse(output.match(/HOME_WRITER=(.*)/)![1]!)
    expect(report.home).not.toBe(userHome)
    expect(report).toMatchObject({ childHomes: [report.home, report.home, report.home], wroteDefaults: true, wroteDocs: true })
    expect(existsSync(report.home)).toBe(false)
    expect(existsSync(join(userHome, '.craft-agent'))).toBe(false)
  }, 60_000)
}

test('every package whose tests can reach the home directory has the preload', () => {
  const missing: string[] = []
  for (const manifestPath of new Bun.Glob('{packages,apps}/*/package.json').scanSync(ROOT)) {
    const directory = manifestPath.replaceAll('\\', '/').replace('/package.json', '')
    const sources = Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '--', directory], { cwd: ROOT })
      .stdout.toString().split('\n').filter(path => /\.[jt]sx?$/.test(path) && existsSync(join(ROOT, path)))
    if (!sources.some(path => /\.(test|spec|isolated)\.[jt]sx?$/.test(path))) continue

    const manifest = JSON.parse(readFileSync(join(ROOT, manifestPath), 'utf8'))
    const reachesHome = '@craft-agent/shared' in { ...manifest.dependencies, ...manifest.devDependencies }
      || sources.some(path => /\bhomedir\(/.test(readFileSync(join(ROOT, path), 'utf8')))
    const config = join(ROOT, directory, 'bunfig.toml')
    if (reachesHome && !(existsSync(config) && readFileSync(config, 'utf8').includes('../../scripts/test-home.ts'))) missing.push(directory)
  }
  expect(missing).toEqual([])
})
