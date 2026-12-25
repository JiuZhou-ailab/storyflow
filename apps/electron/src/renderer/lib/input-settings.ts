// input: Renderer electronAPI input-setting IPC methods
// output: Small loaders for chat input settings
// pos: Shared renderer access point for input preferences used by chat UI

type SendMessageKey = 'enter' | 'cmd-enter'
const listeners = new Set<(key: SendMessageKey) => void>()

let pendingSendMessageKey: Promise<'enter' | 'cmd-enter' | null> | null = null

export async function loadSendMessageKeySetting(): Promise<'enter' | 'cmd-enter'> {
  if (!pendingSendMessageKey) {
    const request = window.electronAPI.getSendMessageKey().finally(() => {
      if (pendingSendMessageKey === request) pendingSendMessageKey = null
    })
    pendingSendMessageKey = request
  }

  return (await pendingSendMessageKey) ?? 'enter'
}

export function subscribeSendMessageKey(listener: (key: SendMessageKey) => void) {
  let initialReadPending = true
  const changed = (key: SendMessageKey) => {
    initialReadPending = false
    listener(key)
  }
  listeners.add(changed)
  if (window.electronAPI) {
    void loadSendMessageKeySetting().then(key => {
      if (initialReadPending) listener(key)
    }).catch(error => console.error('Failed to load send message key:', error))
  }
  return () => {
    initialReadPending = false
    listeners.delete(changed)
  }
}

export async function saveSendMessageKeySetting(key: SendMessageKey) {
  await window.electronAPI.setSendMessageKey(key)
  pendingSendMessageKey = null
  for (const listener of listeners) listener(key)
}
