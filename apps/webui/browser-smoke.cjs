// Run with Node and Playwright on NODE_PATH after building WebUI and the demo.
// DEMO_DIR can point to a temporary vite.demo.config.ts build.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require('playwright')

const origin = 'http://localhost'
const workspace = { id: 'sample', slug: 'sample', name: 'Sample project', rootPath: '/sample', createdAt: 1, rootAvailable: true }
const session = {
  id: 'story', name: 'First chapter', workspaceId: workspace.id, workspaceName: workspace.name,
  lastMessageAt: Date.now(), createdAt: Date.now(), isProcessing: false,
  messages: [{ id: 'first', role: 'assistant', timestamp: Date.now(), content: 'Chapter text' }],
}
let browser
before(async () => { browser = await chromium.launch() })
after(async () => { await browser?.close() })

async function openPage(t, api = {}) {
  const page = await browser.newPage({ viewport: { width: 1240, height: 850 }, locale: 'en-US' })
  page.setDefaultTimeout(10000)
  t.after(async () => {
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, t.name + '.png'), fullPage: true })
    await page.close()
  })
  page.on('pageerror', error => t.diagnostic(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const file = url.pathname
    if (api[file]) return api[file](route)
    if (file.startsWith('/api/')) return route.fulfill({ json: { enabled: false } })
    if (file.startsWith('/demo/')) {
      const dir = process.env.DEMO_DIR || path.resolve(__dirname, '../marketing/public/demo')
      return route.fulfill({ path: path.join(dir, file.slice(6) || 'index.html') })
    }
    if (file.startsWith('/assets/') || file === '/' || file === '/login') {
      return route.fulfill({ path: path.join(__dirname, 'dist', file === '/' ? 'index.html' : file === '/login' ? 'login.html' : file) })
    }
    return route.abort()
  })
  return page
}

test('workspace', async t => {
  const page = await openPage(t, { '/api/config': r => r.fulfill({ json: { wsUrl: 'ws://localhost/rpc' } }) })
  const replies = {
    'LLM_Connection:listWithStatus': [],
    'drafts:getAll': {},
    'workspaceSettings:get': {},
    'sessions:getPermissionModeState': { permissionMode: 'allow-all', modeVersion: 1 },
    'server:getActiveSessions': [],
    'preferences:read': { content: '', exists: false, path: '' },
    'system:homeDir': '/home',
    'automations:get': { automations: {} },
    'automations:getLastExecuted': {},
    'sources:get': [],
    'statuses:list': [],
    'labels:list': [],
    'views:list': [],
    'skills:get': [],
    'workspaces:get': [workspace],
    'window:resolveRuntimeWorkspace': workspace,
    'sessions:get': [session],
    'sessions:listByWorkspace': [session],
    'sessions:getMessages': session,
    'sessions:getUnreadSummary': { totalUnreadSessions: 0, byWorkspace: {}, hasUnreadByWorkspace: {} },
  }
  let workspaceId
  await page.routeWebSocket('**/rpc', ws => ws.onMessage(raw => {
    const msg = JSON.parse(raw)
    if (msg.type === 'handshake') {
      workspaceId = msg.workspaceId
      ws.send(JSON.stringify({ id: msg.id, type: 'handshake_ack', clientId: 'test', registeredChannels: Object.keys(replies) }))
    } else if (msg.type === 'request') {
      ws.send(JSON.stringify({ id: msg.id, type: 'response', result: replies[msg.channel] ?? null }))
    }
  }))
  await page.goto(origin + '/?workspace=sample')
  await page.getByText(session.name, { exact: true }).first().click()
  await page.getByText('Chapter text').first().waitFor()
  assert.equal(workspaceId, workspace.id)
})

test('demo', async t => {
  const page = await openPage(t)
  await page.goto(origin + '/demo/')
  await page.getByText('苏白准时开播', { exact: false }).first().waitFor()
  for (const width of [960, 900]) {
    await page.setViewportSize({ width, height: 850 })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  }
  await page.getByRole('textbox').first().waitFor()
  assert.equal(await page.getByText(/示例项目加载失败/).count(), 0)
})

const neon = r => r.fulfill({ json: { enabled: true, emailSignUpEnabled: true, passwordAuthEnabled: false } })
async function register(page) {
  await page.goto(origin + '/login?workspace=sample')
  await page.locator('.mode-switch button').last().click()
  await page.fill('#email', 'reader@example.com')
  await page.fill('#email-password', 'test-password')
  await page.locator('.primary-button').click()
}

test('verification', async t => {
  let resent = false
  const page = await openPage(t, {
    '/api/auth/neon/config': neon,
    '/api/auth/neon/email': r => r.fulfill({ status: 202, json: { status: 'verification-required' } }),
    '/api/auth/neon/resend': r => {
      resent = r.request().postDataJSON().email === 'reader@example.com'
      return r.fulfill({ json: { ok: true } })
    },
    '/api/auth/neon/verify': r => r.fulfill({ json: { ok: r.request().postDataJSON().otp === '012345' } }),
  })
  await register(page)
  await page.locator('.verification-card').waitFor()
  assert.equal(await page.locator('input').count(), 1)
  await page.setViewportSize({ width: 375, height: 760 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.fill('#otp', '111111')
  await page.locator('.primary-button').click()
  await page.locator('.verification-card .notice--error').waitFor()
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'otp.png'), fullPage: true })
  await page.getByText('Resend code').click()
  await page.locator('.verification-card .notice--success').waitFor()
  await page.fill('#otp', '012345')
  await page.locator('.primary-button').click()
  await page.locator('#email-password').waitFor()
  assert.ok(resent)
})

test('resume-verification', async t => {
  let resent
  const page = await openPage(t, {
    '/api/auth/neon/config': neon,
    '/api/auth/neon/email': r => r.fulfill({
      status: 202, json: { status: 'verification-required', email: 'reader@example.com' },
    }),
    '/api/auth/neon/verify': r => r.fulfill({ status: 429, json: { ok: false } }),
    '/api/auth/neon/resend': r => {
      resent = r.request().postDataJSON().email
      return r.fulfill({ json: { ok: true } })
    },
  })
  await register(page)
  await page.locator('#otp').waitFor()
  await page.reload()
  await page.fill('#email', 'reader@example.com')
  await page.fill('#email-password', 'test-password')
  await page.locator('.primary-button').click()
  await page.fill('#otp', '012345')
  await page.locator('.primary-button').click()
  await page.getByText('Please try again later.').waitFor()
  await page.getByText('Resend code').click()
  await page.locator('.verification-card .notice--success').waitFor()
  assert.equal(resent, 'reader@example.com')
})

test('pending-registration', async t => {
  const page = await openPage(t, { '/api/auth/neon/config': neon, '/api/auth/neon/email': () => {} })
  await register(page)
  assert.ok(await page.locator('.mode-switch button').first().isDisabled())
})

test('slow-config', async t => {
  const page = await openPage(t, { '/api/auth/neon/config': neon, '/api/auth/feishu/config': () => {} })
  await page.goto(origin + '/login')
  await page.locator('#email').waitFor({ timeout: 2000 })
  await page.getByText('Retry').waitFor()
  assert.ok(await page.locator('#email').isVisible())
  assert.equal(await page.locator('#server-token').count(), 0)
})

test('failed-config', async t => {
  let retry = false
  const page = await openPage(t, {
    '/api/auth/neon/config': r => retry ? neon(r) : r.abort(),
    '/api/auth/feishu/config': r => r.fulfill({ status: 503 }),
  })
  await page.goto(origin + '/login')
  await page.locator('.auth-card').waitFor()
  assert.equal(await page.locator('#server-token').count(), 0)
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'config-error.png') })
  retry = true
  await page.getByText('Retry').first().click()
  await page.locator('#email').waitFor()
})

test('no-methods', async t => {
  const page = await openPage(t, {
    '/api/auth/neon/config': r => r.fulfill({ json: { enabled: false, passwordAuthEnabled: false } }),
  })
  await page.goto(origin + '/login')
  await page.getByText('No login method is configured on this server.').waitFor()
  assert.equal(await page.locator('input').count(), 0)
})

test('logout', async t => {
  let attempts = 0
  const page = await openPage(t, {
    '/api/config': r => r.fulfill({ status: 503 }),
    '/api/auth/logout': r => ++attempts === 1 ? r.abort() : r.fulfill({ status: attempts === 2 ? 503 : 204 }),
  })
  await page.goto(origin)
  for (let i = 0; i < 2; i++) {
    await page.getByText('Log Out', { exact: true }).click()
    await page.getByRole('alert').waitFor()
    assert.equal(page.url(), origin + '/')
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'logout-error.png') })
  }
  await page.getByText('Log Out', { exact: true }).click()
  await page.waitForURL(origin + '/login')
})

for (const method of ['email', 'token']) test(method + '-return', async t => {
  const page = await openPage(t, {
    '/api/config': r => r.fulfill({ status: 401 }),
    '/api/auth/neon/config': r => r.fulfill({ json: { enabled: true } }),
    '/api/auth/neon/email': r => r.fulfill({ json: { ok: true } }),
    '/api/auth': r => r.fulfill({ json: { ok: true } }),
  })
  await page.goto(origin + '/?workspace=sample&next=//other.example')
  await page.waitForURL('**/login*')
  assert.equal(page.url(), origin + '/login?workspace=sample')
  await page.route(origin + '/**', r => r.request().isNavigationRequest() ? r.fulfill({ body: 'ok' }) : r.fallback())
  if (method === 'email') await page.fill('#email', 'reader@example.com')
  await page.fill(method === 'email' ? '#email-password' : '#server-token', 'test-password')
  await page.locator(method === 'email' ? '.primary-button' : '.server-form button').click()
  await page.waitForURL(origin + '/?workspace=sample')
})
