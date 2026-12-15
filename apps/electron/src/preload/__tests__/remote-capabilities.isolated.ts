// input: Thin-client preload with Electron shell and connection startup stubbed
// output: Remote handler registration and URL validation coverage
// pos: Desktop preload capability boundary
import { expect, mock, spyOn, test } from 'bun:test'
import { CLIENT_OPEN_EXTERNAL, WsRpcClient } from '@craft-agent/server-core/transport'

const openExternal = mock(async (_url: string) => {})
mock.module('electron', () => ({
  contextBridge: { exposeInMainWorld() {} },
  ipcRenderer: { sendSync() {}, send() {} },
  shell: { openExternal },
  webUtils: {},
}))

test('thin client registers no file handlers and only opens HTTP(S) URLs', async () => {
  process.env.CRAFT_SERVER_URL = 'wss://example.com'
  spyOn(WsRpcClient.prototype, 'connect').mockImplementation(() => {})
  const registrations = spyOn(WsRpcClient.prototype, 'handleCapability')
  await import('../bootstrap')

  expect(registrations.mock.calls.map(([channel]) => channel).sort()).toEqual([
    'client:confirmDialog', 'client:openExternal',
  ])
  const open = registrations.mock.calls.find(([channel]) => channel === CLIENT_OPEN_EXTERNAL)![1]
  for (const url of ['file:///example', 'mailto:user@example.com', 'custom://example', 'craftagents://allSessions?window=full', '/relative']) {
    expect(() => open(url)).toThrow('URL must use HTTP or HTTPS')
  }
  expect(openExternal).not.toHaveBeenCalled()
  for (const url of ['http://example.com/', 'https://example.com/']) {
    await open(url)
    expect(openExternal).toHaveBeenCalledWith(url)
  }
})
