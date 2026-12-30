export const SIDEBAR_BROWSER_PARTITION = 'persist:browser-pane'
export const SIDEBAR_COMMAND = 'sidebar-browser:command'
export const SIDEBAR_EVENT = 'sidebar-browser:event'

export type SidebarCommand =
  | { type: 'sync'; sessionId: string; selected: boolean; visible: boolean }
  | { type: 'navigate'; url: string }
  | { type: 'detach' }
  | { type: 'takeover'; active: boolean }
export type SidebarEvent =
  | { type: 'popup'; url: string }
  | { type: 'focus' | 'hide' | 'close' }
  | { type: 'control' | 'capture' | 'takeover' | 'return-pending'; active: boolean }

export interface SidebarBridge {
  command(id: number, command: SidebarCommand): Promise<void>
  subscribe(listener: (id: number, event: SidebarEvent) => void): () => void
}

declare global {
  interface Window { sidebarBrowser: SidebarBridge }
}
