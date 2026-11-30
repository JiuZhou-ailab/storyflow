// Native Electron IPC only; these operations are not WebSocket RPC channels.
export const CHATGPT_PLAN_IPC = {
  STATUS: 'chatgpt-plan:status',
  CONNECT: 'chatgpt-plan:connect',
  CANCEL: 'chatgpt-plan:cancel',
  DISCONNECT: 'chatgpt-plan:disconnect',
} as const
