import { contextBridge, ipcRenderer } from 'electron'
import { SIDEBAR_COMMAND, SIDEBAR_EVENT, type SidebarBridge, type SidebarEvent } from '../shared/sidebar-browser'

const bridge: SidebarBridge = {
  command: (id, command) => ipcRenderer.invoke(SIDEBAR_COMMAND, id, command),
  subscribe(listener) {
    const receive = (_event: Electron.IpcRendererEvent, id: number, event: SidebarEvent) => listener(id, event)
    ipcRenderer.on(SIDEBAR_EVENT, receive)
    return () => ipcRenderer.removeListener(SIDEBAR_EVENT, receive)
  },
}
contextBridge.exposeInMainWorld('sidebarBrowser', bridge)
