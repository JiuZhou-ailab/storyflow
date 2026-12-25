import { AsyncLocalStorage } from 'node:async_hooks'
import type { PlatformAdapter } from './types'

// Lark's generated methods don't forward AbortSignal to their HTTP client.
// Scope it to one adapter call, including any asynchronous token lookup.
const signals = new AsyncLocalStorage<AbortSignal>()
export function outboundSignal(): AbortSignal | undefined {
  return signals.getStore()
}

export class OutboundTimeout extends Error {}

export function isOutboundTimeout(error: unknown): boolean {
  if (error instanceof OutboundTimeout) return true
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError' || /\b(?:timeout|timed out|ETIMEDOUT)\b/i.test(error.message)
}

export type OutboundAdapter = Pick<PlatformAdapter,
  'capabilities' | 'sendText' | 'editMessage' | 'sendButtons' | 'sendTyping' | 'sendFile'
>

// Race only the I/O. All state changes and subsequent chunks stay on the
// caller's side of the deadline even if a transport ignores cancellation.
export function boundedAdapter(adapter: PlatformAdapter, timeoutMs: number): OutboundAdapter {
  async function request<T>(operation: string, send: () => Promise<T>): Promise<T> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new OutboundTimeout(`${operation} timed out after ${timeoutMs}ms`)
        reject(error)
        controller.abort(error)
      }, timeoutMs)
    })
    try {
      return await Promise.race([signals.run(controller.signal, send), deadline])
    } finally {
      clearTimeout(timer!)
    }
  }

  return {
    capabilities: adapter.capabilities,
    sendText: (...args) => request('sendText', () => adapter.sendText(...args)),
    editMessage: (...args) => request('editMessage', () => adapter.editMessage(...args)),
    sendButtons: (...args) => request('sendButtons', () => adapter.sendButtons(...args)),
    sendTyping: (...args) => request('sendTyping', () => adapter.sendTyping(...args)),
    sendFile: (...args) => request('sendFile', () => adapter.sendFile(...args)),
  }
}
