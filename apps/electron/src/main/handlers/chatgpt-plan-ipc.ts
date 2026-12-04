import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { CHATGPT_PLAN_CONNECTION_SLUG } from '@craft-agent/shared/config'
import { resolveRuntimeWorkspaceById } from '@craft-agent/shared/workspaces'
import { CHATGPT_PLAN_IPC } from '../../shared/chatgpt-plan-ipc'
import type { ChatGptPlanService } from '../chatgpt-plan'

export function registerChatGptPlanIpc(deps: {
  service?: ChatGptPlanService
  workspaceForWindow: (webContentsId: number) => string | null | undefined
  stopConnection: (slug: string) => Promise<void>
}) {
  const { service } = deps
  let owner: number | undefined
  const unavailable = { success: false, error: 'ChatGPT plan is available only in a local Storyflow workspace.' }

  function localWorkspace(event: IpcMainInvokeEvent): string | undefined {
    if (!service || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame) return
    const id = deps.workspaceForWindow(event.sender.id)
    if (id === '') return id // Registered workspace-less desktop (Project Hub).
    const workspace = id ? resolveRuntimeWorkspaceById(id) : null
    if (workspace && !workspace.remoteServer) return workspace.id
  }

  ipcMain.handle(CHATGPT_PLAN_IPC.STATUS, async event => {
    if (!service || localWorkspace(event) === undefined) return { available: false, connected: false }
    return { available: true, ...await service.status() }
  })

  ipcMain.handle(CHATGPT_PLAN_IPC.CONNECT, async (event, differentAccount?: boolean) => {
    const workspaceId = localWorkspace(event)
    if (!service || workspaceId === undefined) return unavailable
    if (owner !== undefined) return { success: false, error: 'ChatGPT sign-in is already open.' }
    owner = event.sender.id
    const cancel = () => service.cancel()
    event.sender.once('destroyed', cancel)
    try {
      await service.connect(() => localWorkspace(event) === workspaceId, differentAccount === true)
      await deps.stopConnection(CHATGPT_PLAN_CONNECTION_SLUG)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Could not connect ChatGPT.' }
    } finally {
      event.sender.removeListener('destroyed', cancel)
      owner = undefined
    }
  })

  ipcMain.handle(CHATGPT_PLAN_IPC.CANCEL, event => {
    if (!event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame && owner === event.sender.id) {
      service?.cancel()
    }
  })

  ipcMain.handle(CHATGPT_PLAN_IPC.DISCONNECT, async event => {
    if (!service || localWorkspace(event) === undefined) return unavailable
    try {
      const revoked = await service.disconnect(() => deps.stopConnection(CHATGPT_PLAN_CONNECTION_SLUG))
      return revoked ? { success: true } : {
        success: false,
        error: 'Disconnected on this device. Open ChatGPT settings to confirm remote revocation.',
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Could not disconnect ChatGPT.' }
    }
  })
}
