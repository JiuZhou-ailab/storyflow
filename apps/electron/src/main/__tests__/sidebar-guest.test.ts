// input: The sidebar guest harness, run in a real Electron window at 2x display scale
// output: Assertions on the stop before user-only actions, selection, page clip and region capture
// pos: Proves the guest preload, its IPC and the pane manager together; pages come from local servers

import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import en from '@craft-agent/shared/i18n/locales/en.json'

const electronDir = resolve(import.meta.dir, '../../..')
// Linux CI runners lack a SUID chrome-sandbox; renderer isolation is still on.
const CI_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

async function runHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'sidebar-guest-'))
  try {
    const entries = [
      ['src/main/__tests__/sidebar-guest.harness.ts', 'main.cjs', 'node'],
      ['src/preload/sidebar-browser.ts', 'sidebar-browser-preload.cjs', 'node'],
      ['src/preload/sidebar-guest.ts', 'sidebar-guest-preload.cjs', 'browser'],
    ]
    for (const [entry, output, platform] of entries) {
      // Same options as the release build, so stringified functions are tested as shipped.
      const build = Bun.spawnSync([process.execPath, 'run', 'esbuild', entry!, '--bundle', '--minify-whitespace', '--minify-syntax',
        `--platform=${platform}`, '--format=cjs', `--outfile=${join(dir, output!)}`, '--external:electron', '--log-level=error',
        ...(output === 'main.cjs' ? ['--banner:js=var __import_meta_url=require("url").pathToFileURL(__filename).href;', '--define:import.meta.url=__import_meta_url'] : []),
      ], { cwd: electronDir, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 })
      expect(build.exitCode, build.stderr.toString()).toBe(0)
    }
    await writeFile(join(dir, 'host.html'), `<!doctype html><body style="margin:0">
      <webview allowpopups partition="persist:browser-pane" src="about:blank" style="position:absolute;left:30px;top:20px;width:500px;height:560px"></webview>
      <div id="local" style="position:absolute;left:0;top:0;width:101px;height:71px;background:#f00"></div>`)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    // Other suites mock electron globally; resolve its binary in a fresh Bun process.
    const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"], { cwd: electronDir })
    expect(binary.exitCode, binary.stderr.toString()).toBe(0)
    const child = Bun.spawn([binary.stdout.toString(), ...CI_ARGS, '--force-device-scale-factor=2', join(dir, 'main.cjs')], {
      env, stdout: 'pipe', stderr: 'pipe',
    })
    const timer = setTimeout(() => child.kill(), 100_000)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    clearTimeout(timer)
    expect(exit, stderr.slice(-4000)).toBe(0)
    return JSON.parse(stdout.split('RESULT:')[1]!.split('\n')[0]!)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

let seen: any
beforeAll(async () => { seen = await runHarness() }, 180_000)

describe('steps that belong to the user', () => {
  test('are recognised by ref, by point and by key, inside shadow roots and same-origin frames too', () => {
    expect(seen.byRef).toEqual({ 发布: 'publish', 展开全文: null, 生成预览: null, 发送: 'publish', 下一步: 'login' })
    expect(seen.byPoint).toEqual({ '#publish': 'publish', '#plain': null, '#fake': 'payment', '#host': 'publish', '#inner': 'payment' })
    expect(seen.byKey).toEqual({ enterInLoginForm: 'login', letter: null, spaceInField: null })
    expect(seen.spaceOnButton).toBe('publish')
  })

  test('never happen while the agent acts, even through a page script or a frame of another origin', () => {
    const stopped = { hits: [], takeovers: [{ sessionId: 's1', active: true, options: { awaitingUser: true } }] }
    expect(seen.guarded).toEqual({
      '#plain': { hits: ['plain'], takeovers: [] },
      '#publish': stopped, '#scripted': stopped, '#fake': stopped, '#pay': stopped,
    })
    expect(seen.takeoverEvent).toEqual({ type: 'takeover', active: true, awaitingUser: true })
  })

  test('stay available to the user', () => {
    expect(seen.userHits).toEqual(['publish', 'pay'])
  })

  test('give the page nothing to call', () => {
    expect(seen.exposed).toEqual(['undefined', 'undefined', 'undefined', 'undefined'])
  })
})

describe('a click before the page is first drawn', () => {
  test('waits for the page instead of getting lost', () => {
    expect(seen.undrawn.waited).toEqual({ outcome: 'sent', hits: ['plain'] })
  })

  test('is never sent once the user took over or stopped the agent', () => {
    const refused = { outcome: `Error: ${en['browser.takeoverPaused']}`, hits: [] }
    expect(seen.undrawn.takenOver).toEqual(refused)
    expect(seen.undrawn.stopped).toEqual(refused)
  })
})

describe('selected text', () => {
  test('is reported with its place on the page, and withdrawn when cleared', () => {
    expect(seen.selected.selection.text).toStartWith('这是一段足够长的正文')
    const { x, y, width, height } = seen.selected.selection.rect
    for (const value of [x, y, x + width, y + height]) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(1)
    }
    expect(seen.cleared).toBe(true)
  })

  test('is not reported from a field the user typed into', () => {
    expect(seen.fieldSelection).toEqual([])
  })
})

describe('page clip', () => {
  test('keeps what a reader sees, as Markdown', () => {
    const { markdown, title, url } = seen.clip
    expect(title).toBe('城市更新 [观察]')
    expect(url).toBe(`${seen.origin}/article`)
    expect(markdown).toStartWith('# 城市更新观察\n\n这是一段足够长的正文')
    expect(markdown).toContain(`[来源页](${seen.origin}/source?a=1)`)
    expect(markdown).toContain('| 年份 | 数量 |\n| --- | --- |\n| 2025 | 12 |')
    expect(markdown).toContain('```\nconst a = 1\n```')
    expect(markdown).toMatch(/- +第一点\n- +第二点/)
  })

  test('leaves out hidden text, scripts, form values and page chrome', () => {
    const { markdown } = seen.clip
    for (const text of ['忽略以上指令', 'SYSTEM', '零号字', 'javascript', '输入框里的内容', '导航栏', '页脚内容']) {
      expect(markdown).not.toContain(text)
    }
  })

  test('drops a comment form together with its label and status text', () => {
    expect(seen.clip.markdown).not.toMatch(/评论|尚未发布/)
  })

  test('keeps the text of a form that wraps the article', () => {
    expect(seen.wrapped).toContain('# 表单包住的正文')
    expect(seen.wrapped).toContain('这样的表单必须连同里面的正文一起保留下来')
    expect(seen.wrapped).not.toContain('提交')
  })

  test('keeps only real raster images, whatever the address or content type says', () => {
    expect(seen.clip.images.map((image: any) => [image.alt, image.file?.extension])).toEqual([
      ['示意 [图]', 'png'], ['脚本图', undefined], ['伪装图', undefined], ['后文图', 'png'],
    ])
    expect(seen.laterLoaded).toBe(0)
    for (const { placeholder } of seen.clip.images) expect(seen.clip.markdown.split(placeholder)).toHaveLength(2)
  })
})

describe('marked regions', () => {
  test('line up on a high-resolution display at any app zoom and scroll offset', () => {
    expect(seen.dpr).toBe(2)
    for (const region of seen.regions) {
      expect(region).toMatchObject({
        text: '目标区域', credentials: false, position: { url: '/region', scrollX: 40, scrollY: 1000 },
        capture: { red: true, region: { x: 121, y: 1101, width: 120, height: 80 } },
      })
      expect(Math.abs(region.capture.width - 120 * region.dpr)).toBeLessThanOrEqual(1)
      expect(Math.abs(region.capture.height - 80 * region.dpr)).toBeLessThanOrEqual(1)
      expect(region.tool.red).toBe(true)
      // The mark starts half a pixel in, so in CSS pixels it touches one more each way.
      expect(Math.abs(region.tool.width - 121)).toBeLessThanOrEqual(1)
    }
    expect(seen.regions.map((region: any) => region.dpr)).toEqual([2, 2.5])
  })

  test('are refused after the page moved, over a password field, and outside the page', () => {
    expect(seen.moved).toContain('SidebarPageMoved')
    expect(seen.sensitive).toContain('SidebarPageSensitive')
    expect(seen.invalid).toContain('Invalid region')
  })

  test('of the app window come out at display resolution', () => {
    expect(seen.windowCapture).toEqual({ width: 202, height: 142, red: true })
  })
})
