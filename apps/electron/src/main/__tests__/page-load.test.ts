// input: loadPage with a fake WebContents that replays Electron's load events.
// output: Assertions that only the new address decides the result.
// pos: Unit coverage for page-load.ts. The event orders were recorded from Electron 45; e2e/issue-747-browser-navigate.ts runs the real ones.

import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'bun:test'
import { loadPage } from '../page-load'

const OLD = 'https://old.test/'
const NEW = 'https://new.test/'
const ABORTED = [-3, 'ERR_ABORTED'] as const

function page({ loading = true } = {}) {
  const native = Promise.withResolvers<void>()
  const requested: string[] = []
  const contents = Object.assign(new EventEmitter(), {
    isLoading: () => loading,
    loadURL: (url: string) => { requested.push(url); return native.promise },
  })
  const emit = (name: string, ...args: unknown[]) => contents.emit(name, {}, ...args)
  /** Events of one document in the main frame, or in an embedded one. */
  const events = (url: string, routingId: number, isMainFrame = true) => ({
    start: (sameDocument = false) => emit('did-start-navigation', url, sameDocument, isMainFrame, 1, 1),
    redirect: () => emit('did-redirect-navigation', url, false, isMainFrame, 1, 1),
    show: () => emit('did-frame-navigate', url, 200, 'OK', isMainFrame, 1, routingId),
    showError: (errno: number, code: string) => emit('did-fail-provisional-load', errno, code, url, isMainFrame, 1, routingId),
    fail: (errno: number, code: string) => emit('did-fail-load', errno, code, url, isMainFrame, 1, routingId),
    finish: () => emit('did-frame-finish-load', isMainFrame, 1, routingId),
  })
  const open = (url = NEW) => {
    let result: string | undefined
    loadPage(contents as unknown as Electron.WebContents, url).then(
      () => { result = 'loaded' },
      (error: NodeJS.ErrnoException & { url?: string }) => { result = `${error.code} ${error.errno} ${error.url}` },
    )
    return async () => { await Bun.sleep(0); return result }
  }
  const listeners = () => contents.eventNames().reduce((count, name) => count + contents.listenerCount(name), 0)
  return { native, requested, emit, events, open, listeners, old: events(OLD, 1), next: events(NEW, 2) }
}

describe('loadPage while another page is loading', () => {
  it('ignores the previous page finishing before the new one appears', async () => {
    const { old, next, open, native, listeners } = page()
    const result = open()
    next.start()
    old.finish()
    native.resolve()
    expect(await result()).toBeUndefined()
    next.show()
    expect(await result()).toBeUndefined()
    next.finish()
    expect(await result()).toBe('loaded')
    expect(listeners()).toBe(0)
  })

  it('does not wait for an old page that never finishes once the new page is shown', async () => {
    const { next, open } = page()
    const result = open()
    // The old loadURL promise remains unresolved for the whole test.
    next.start()
    next.show()
    next.finish()
    expect(await result()).toBe('loaded')
  })

  it('ignores the previous page being cut off, before or after the new one appears', async () => {
    for (const late of [false, true]) {
      const { old, next, open, native } = page()
      const result = open()
      next.start()
      if (late) next.show()
      old.fail(...ABORTED)
      old.finish()
      native.reject(Object.assign(new Error('old'), { errno: -3, code: 'ERR_ABORTED', url: OLD }))
      expect(await result()).toBeUndefined()
      if (!late) next.show()
      next.finish()
      expect(await result()).toBe('loaded')
    }
  })

  it('ignores a previous page that still appears after the new load has started', async () => {
    const { old, next, open } = page()
    const result = open()
    next.start()
    old.show()
    old.finish()
    expect(await result()).toBeUndefined()
    next.show()
    next.finish()
    expect(await result()).toBe('loaded')
  })

  it('ignores embedded pages', async () => {
    const { events, next, open } = page()
    const result = open()
    const embedded = events(NEW, 3, false)
    embedded.start()
    next.start()
    embedded.show()
    embedded.fail(-102, 'ERR_CONNECTION_REFUSED')
    embedded.finish()
    expect(await result()).toBeUndefined()
    next.show()
    next.finish()
    expect(await result()).toBe('loaded')
  })

  it('follows redirects of the new address', async () => {
    const { events, old, next, open } = page()
    const result = open()
    const end = events('https://end.test/', 2)
    next.start()
    end.redirect()
    old.fail(...ABORTED)
    end.show()
    end.finish()
    expect(await result()).toBe('loaded')
  })

  it('reports the failure of the new address, once its error page is there', async () => {
    const { old, next, open } = page()
    const result = open()
    next.start()
    old.fail(...ABORTED)
    next.showError(-102, 'ERR_CONNECTION_REFUSED')
    next.fail(-102, 'ERR_CONNECTION_REFUSED')
    expect(await result()).toBeUndefined()
    next.finish()
    expect(await result()).toBe(`ERR_CONNECTION_REFUSED -102 ${NEW}`)
  })

  it('reports Stop as aborted, before and after the new page appears', async () => {
    for (const shown of [false, true]) {
      const { old, next, emit, open } = page()
      const result = open()
      next.start()
      if (shown) next.show()
      const current = shown ? next : old
      current.fail(...ABORTED)
      current.finish()
      emit('did-stop-loading')
      expect(await result()).toBe(`ERR_ABORTED -3 ${NEW}`)
    }
  })

  it('reports an address that never becomes a page, such as a download', async () => {
    const { old, next, emit, open, listeners } = page()
    const result = open()
    next.start()
    old.finish()
    emit('did-stop-loading')
    expect(await result()).toBe(`ERR_FAILED -2 ${NEW}`)
    expect(listeners()).toBe(0)
  })

  it('reports being replaced by a newer address', async () => {
    const { events, next, open } = page()
    const result = open()
    next.start()
    events('https://newer.test/', 3).start()
    expect(await result()).toBe('ERR_ABORTED -3 https://newer.test/')
  })

  it('is not replaced by the new page moving within itself', async () => {
    const { events, next, open } = page()
    const result = open()
    next.start()
    next.show()
    events(`${NEW}#part`, 2).start(true)
    expect(await result()).toBeUndefined()
    next.finish()
    expect(await result()).toBe('loaded')
  })

  it('finishes when the address is a place in the page already shown', async () => {
    const { events, emit, open } = page()
    const result = open(`${OLD}#part`)
    events(`${OLD}#part`, 1).start(true)
    emit('did-navigate-in-page', `${OLD}#part`, true, 1, 1)
    expect(await result()).toBe('loaded')
  })

  it('waits for the load already on its way when the same address is opened twice', async () => {
    // Chromium drops the second request, so no start is reported.
    for (const redirected of [false, true]) {
      const { events, old, next, open } = page()
      const result = open('HTTPS://new.test')
      const end = redirected ? events('https://end.test/', 2) : next
      if (redirected) end.redirect()
      old.show()
      old.fail(...ABORTED)
      old.finish()
      expect(await result()).toBeUndefined()
      end.show()
      end.finish()
      expect(await result()).toBe('loaded')
    }
  })

  it('reports being replaced after opening the same address twice', async () => {
    const { events, open } = page()
    const result = open()
    events('https://newer.test/', 3).start()
    expect(await result()).toBe('ERR_ABORTED -3 https://newer.test/')
  })

  it('ends when the page is closed', async () => {
    const { next, emit, open, listeners } = page()
    const result = open()
    next.start()
    emit('destroyed')
    expect(await result()).toBe(`ERR_FAILED -2 ${NEW}`)
    expect(listeners()).toBe(0)
  })

  it('passes on an address that Electron refuses outright', async () => {
    const { native, open, listeners } = page()
    const result = open('http://[bad/')
    native.reject(Object.assign(new Error('refused'), { errno: -300, code: 'ERR_INVALID_URL', url: 'http://[bad/' }))
    expect(await result()).toBe('ERR_INVALID_URL -300 http://[bad/')
    expect(listeners()).toBe(0)
  })
})

it('leaves a page that is not loading to Electron', async () => {
  const { native, requested, open, listeners } = page({ loading: false })
  const result = open()
  expect(requested).toEqual([NEW])
  expect(listeners()).toBe(0)
  native.resolve()
  expect(await result()).toBe('loaded')
})
