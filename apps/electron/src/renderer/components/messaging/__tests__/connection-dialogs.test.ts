// input: Messaging credential dialog sources
// output: Guards for validation invalidation and late responses
// pos: Renderer contracts independent of the Electron runtime

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

for (const provider of ['Telegram', 'Lark']) {
  test(`${provider} invalidates tests on edits and only settles the active request`, () => {
    const source = readFileSync(new URL(`../${provider}ConnectDialog.tsx`, import.meta.url), 'utf8')
    expect(source).toContain('setTest(current => current === request ? result : current)')
    expect(source.match(/onChange=\{value => \{\s+setTest\(\{ state: 'idle' \}\)/g)).toHaveLength(provider === 'Lark' ? 2 : 1)
    if (provider === 'Lark') {
      for (const domain of ['lark', 'feishu']) {
        expect(source).toContain(`if (domain !== '${domain}') setTest({ state: 'idle' })`)
      }
    }
    expect(source).toContain("test.state !== 'success'")
  })
}
