// input: Normal preload with both embedded and remote workspace connections
// output: URL policy coverage for each connection sharing the same renderer
// pos: Desktop preload capability boundary
import { expect, mock, spyOn, test } from 'bun:test'
import { CLIENT_OPEN_EXTERNAL, WsRpcClient } from '@craft-agent/server-core/transport'

const openExternal = mock(async (_url: string) => {})
mock.module('electron', () => ({
  contextBridge: { exposeInMainWorld() {} },
  ipcRenderer: {
    sendSync(channel: string) {
      if (channel === '__get-ws-endpoint') return { url: 'ws://127.0.0.1:9000' }
      if (channel === '__get-workspace-remote-config') {
        return { url: 'wss://example.com', token: 'test', remoteWorkspaceId: 'remote' }
      }
    },
    send() {},
  },
  shell: { openExternal },
  webUtils: {},
}))

test('only the embedded connection can open craftagents window links', async () => {
  delete process.env.CRAFT_SERVER_URL
  spyOn(WsRpcClient.prototype, 'connect').mockImplementation(() => {})
  const handlers = new Map<string, (url: string) => unknown>()
  spyOn(WsRpcClient.prototype, 'handleCapability').mockImplementation(function (this: WsRpcClient, channel, handler) {
    if (channel === CLIENT_OPEN_EXTERNAL) handlers.set(this.getConnectionState().mode, handler)
  })
  await import('../bootstrap')

  const local = handlers.get('local')!
  const remote = handlers.get('remote')!
  for (const open of [local, remote]) {
    for (const url of ['file:///example', 'mailto:user@example.com', 'custom://example', '/relative']) {
      expect(() => open(url)).toThrow('URL must use HTTP or HTTPS')
    }
    await open('https://example.com')
  }
  for (const mode of ['focused', 'full']) {
    const url = `craftagents://allSessions?window=${mode}`
    expect(() => remote(url)).toThrow('URL must use HTTP or HTTPS')
    await local(url)
    expect(openExternal).toHaveBeenCalledWith(url)
  }
  expect(openExternal).toHaveBeenCalledTimes(4)
})
