import { expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { registerLlmConnectionsHandlers } from './llm-connections'

it('serves the Azure model catalog for the legacy provider ID used by desktop setup', async () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle: (channel, handler) => { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
  }
  registerLlmConnectionsHandlers(server, {} as HandlerDeps)
  const getModels = handlers.get(RPC_CHANNELS.pi.GET_PROVIDER_MODELS)!
  const context = { clientId: 'setup', workspaceId: null, webContentsId: 1, desktopClient: true }

  const catalog = await getModels(context, 'azure')
  expect(catalog.totalCount).toBeGreaterThan(0)
  expect(await getModels(context, 'azure-openai-responses')).toEqual(catalog)
})
