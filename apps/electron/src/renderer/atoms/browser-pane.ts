/**
 * Browser Pane Atoms
 *
 * Jotai atoms for browser instance state in the renderer.
 * Synced from the main process via BROWSER_PANE_STATE_CHANGED IPC events.
 */

import { atom } from 'jotai'
import { selectAtom } from 'jotai/utils'
import { atomFamily } from 'jotai-family'
import type { BrowserInstanceInfo } from '../../shared/types'

/** Map of all browser instances by ID */
export const browserInstancesMapAtom = atom<Map<string, BrowserInstanceInfo>>(new Map())

/** The separate window AI is using for a session. Sidebar pages show their own notice above the page. */
export const browserWindowForSessionAtomFamily = atomFamily(
  (sessionId: string | undefined) => selectAtom(
    browserInstancesMapAtom,
    (map) => {
      if (!sessionId) return null
      let match: BrowserInstanceInfo | null = null
      for (const instance of map.values()) {
        if (instance.surface !== 'sidebar'
          && instance.boundSessionId === sessionId && instance.agentControlActive && instance.isVisible) {
          match = instance
        }
      }
      return match
    },
    Object.is,
  ),
  (a, b) => a === b,
)

/** Sessions with a page AI opened while there was no room to show it beside the conversation. */
export const unseenBrowserPageSessionsAtom = atom<ReadonlySet<string>>(new Set<string>())

export const markBrowserPageUnseenAtom = atom(null, (get, set, sessionId: string, unseen: boolean) => {
  const current = get(unseenBrowserPageSessionsAtom)
  if (current.has(sessionId) === unseen) return
  const next = new Set(current)
  if (unseen) next.add(sessionId)
  else next.delete(sessionId)
  set(unseenBrowserPageSessionsAtom, next)
})

/** The sidebar page to point the user at, while they have not seen it yet. */
export const unseenBrowserPageAtomFamily = atomFamily((sessionId: string | undefined) => atom(get => {
  if (!sessionId || !get(unseenBrowserPageSessionsAtom).has(sessionId)) return null
  const pages = Array.from(get(browserInstancesMapAtom).values()).filter(page =>
    page.surface === 'sidebar' && page.ownerSessionId === sessionId && page.url !== 'about:blank')
  return pages.find(page => page.agentControlActive) ?? pages.at(-1) ?? null
}))

/** Tombstones for instances removed from renderer state (guards against late out-of-order updates) */
export const removedBrowserInstanceIdsAtom = atom<Set<string>>(new Set<string>())

function browserInstanceEqual(a: BrowserInstanceInfo, b: BrowserInstanceInfo): boolean {
  const aKeys = Object.keys(a) as Array<keyof BrowserInstanceInfo>
  const bKeys = Object.keys(b) as Array<keyof BrowserInstanceInfo>
  return aKeys.length === bKeys.length && aKeys.every(key => Object.is(a[key], b[key]))
}

function browserInstancesMapEqual(
  map: Map<string, BrowserInstanceInfo>,
  instances: BrowserInstanceInfo[],
): boolean {
  return map.size === instances.length
    && instances.every(info => {
      const current = map.get(info.id)
      return !!current && browserInstanceEqual(current, info)
    })
}

/** Update a single browser instance (from IPC state change event) */
export const updateBrowserInstanceAtom = atom(
  null,
  (get, set, info: BrowserInstanceInfo) => {
    const removedIds = get(removedBrowserInstanceIdsAtom)
    if (removedIds.has(info.id)) {
      return
    }

    const currentMap = get(browserInstancesMapAtom)
    const current = currentMap.get(info.id)
    if (current && browserInstanceEqual(current, info)) return

    const map = new Map(currentMap)
    map.set(info.id, info)
    set(browserInstancesMapAtom, map)
  }
)

/** Remove a browser instance (when destroyed) */
export const removeBrowserInstanceAtom = atom(
  null,
  (get, set, id: string) => {
    const map = new Map(get(browserInstancesMapAtom))
    map.delete(id)
    set(browserInstancesMapAtom, map)

    const removedIds = new Set(get(removedBrowserInstanceIdsAtom))
    removedIds.add(id)
    set(removedBrowserInstanceIdsAtom, removedIds)
  }
)

/** Set all browser instances at once (from list query) */
export const setBrowserInstancesAtom = atom(
  null,
  (get, set, instances: BrowserInstanceInfo[]) => {
    const currentMap = get(browserInstancesMapAtom)
    if (!browserInstancesMapEqual(currentMap, instances)) {
      const map = new Map<string, BrowserInstanceInfo>()
      for (const info of instances) {
        map.set(info.id, info)
      }
      set(browserInstancesMapAtom, map)
    }

    const currentRemovedIds = get(removedBrowserInstanceIdsAtom)
    let removedIds: Set<string> | null = null
    for (const info of instances) {
      if (currentRemovedIds.has(info.id)) {
        removedIds ??= new Set(currentRemovedIds)
        removedIds.delete(info.id)
      }
    }
    if (removedIds) {
      set(removedBrowserInstanceIdsAtom, removedIds)
    }
  }
)
