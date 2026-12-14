import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'

// The UI entry point imports Vite-only assets that are unrelated to OAuth navigation.
mock.module('@craft-agent/ui', () => ({ openExternalUrl: mock() }))

const { createWebApi } = await import('./web-api')

describe('Web OAuth navigation', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

  afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  })

  function setup(authUrl: string, popupBlocked: boolean) {
    const popup = { closed: false, close: mock(), location: { href: 'about:blank' } }
    const location = { origin: 'https://app.example.com', href: 'https://app.example.com/' }
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { location, open: mock(() => popupBlocked ? null : popup) },
    })

    const { api, client } = createWebApi({ serverUrl: 'wss://app.example.com' })
    const invoke = spyOn(client, 'invoke').mockImplementation(async (channel) => {
      if (channel === 'oauth:cancel') return
      return { success: true, authUrl, flowId: 'test-flow', state: 'test-state' }
    })
    return { api, invoke, popup, location }
  }

  it.each([false, true])('rejects non-web source OAuth URLs (popup blocked: %s)', async (popupBlocked) => {
    const { api, invoke, popup, location } = setup('custom-app:authorize', popupBlocked)

    expect(await api.performOAuth({ sourceSlug: 'example' })).toEqual({
      success: false,
      error: 'URL must use HTTP or HTTPS',
    })
    expect(location.href).toBe('https://app.example.com/')
    expect(popup.location.href).toBe('about:blank')
    expect(popup.close).toHaveBeenCalledTimes(popupBlocked ? 0 : 1)
    expect(invoke).toHaveBeenCalledWith('oauth:cancel', { flowId: 'test-flow', state: 'test-state' })
  })

  it.each([false, true])('rejects non-web Claude OAuth URLs (popup blocked: %s)', async (popupBlocked) => {
    const { api, popup, location } = setup('custom-app:authorize', popupBlocked)

    expect(await api.startClaudeOAuth('example')).toMatchObject({ success: false })
    expect(location.href).toBe('https://app.example.com/')
    expect(popup.location.href).toBe('about:blank')
    expect(popup.close).toHaveBeenCalledTimes(popupBlocked ? 0 : 1)
  })

  it('opens a valid source OAuth URL in the existing popup', async () => {
    const authUrl = 'https://example.com/oauth/authorize'
    const { api, popup } = setup(authUrl, false)

    expect(await api.performOAuth({ sourceSlug: 'example' })).toEqual({ success: true })
    expect(popup.location.href).toBe(authUrl)
    expect(popup.close).not.toHaveBeenCalled()
  })
})
