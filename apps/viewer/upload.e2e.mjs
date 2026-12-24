// Run after building Viewer. Point NODE_PATH at a playwright-core installation with Chromium.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

const dist = process.argv[2] ?? 'dist'
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname.replace(/^\/s\//, '')
    if (path === 'api/broken') return Response.json({ id: 'broken', messages: [null] })
    if (!path || path === 'broken') return new Response(Bun.file(`${dist}/index.html`))
    if (path !== 'storyflow-logo.png' && !path.startsWith('assets/')) return new Response(null, { status: 404 })
    return new Response(Bun.file(`${dist}/${path}`))
  },
})
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1024, height: 720 } })
page.setDefaultTimeout(60000)
const upload = page.locator('.drop-zone')
const alert = page.getByRole('alert')
const select = (contents, name = 'a.json') => page.locator('input[type=file]').setInputFiles({
  name, mimeType: 'application/json', buffer: Buffer.from(contents),
})
const paste = text => page.evaluate(value => {
  const clipboardData = new DataTransfer()
  clipboardData.setData('text/plain', value)
  window.dispatchEvent(new ClipboardEvent('paste', { clipboardData }))
}, text)
const session = JSON.stringify({ id: 'ok', name: 'Test session', messages: [] })
async function check(name, test) {
  await page.goto(new URL('/s/', server.url).href)
  await upload.waitFor()
  try {
    await test()
    console.log('PASS', name)
  } catch (error) {
    console.error('FAIL', name, error.message)
    process.exitCode = 1
  }
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })
}

try {
  await check('keyboard', async () => {
    for (let i = 0; i < 5 && !await upload.evaluate(el => el.matches(':focus')); i++) {
      await page.keyboard.press('Tab')
    }
    assert(await upload.evaluate(el => el.matches('button:focus')))
    for (const key of ['Enter', 'Space']) {
      console.log('Opening file chooser with', key)
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press(key)])
      await chooser.setFiles([])
    }
  })
  await check('damaged', async () => {
    await select(JSON.stringify({ id: 'bad', messages: [{ id: 'a', type: 'user', content: 'Hi' }, null] }))
    assert.match(await alert.innerText(), /2/)
    assert(await upload.isVisible())
  })
  await check('paste', async () => {
    for (const text of ['{"messages":[]}', '{']) {
      await paste(text)
      const message = await alert.innerText()
      await page.reload()
      await select(text)
      await page.getByRole('alert').getByText(message).waitFor()
    }
    await paste(session)
    await page.getByText('Test session').waitFor()
  })
  await check('recovery', async () => {
    await page.goto(new URL('/s/broken', server.url).href)
    await alert.waitFor()
    await page.locator('[role=alert] + button').click()
    await upload.waitFor()
    await select(session)
    await page.getByText('Test session').waitFor()
  })
  await check('uppercase', async () => {
    await select(session, 'a.JSON')
    await page.getByText('Test session').waitFor()
  })
} finally {
  await browser.close()
  server.stop()
}
