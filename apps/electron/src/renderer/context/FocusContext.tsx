import * as React from "react"
import { createContext, useContext, useState, useCallback, useRef, useMemo } from "react"
import { setCurrentZone } from '@/actions/keybinding-context'

/**
 * Focus zone identifiers - ordered for Tab navigation
 */
export type FocusZoneId = 'sidebar' | 'navigator' | 'chat'

/**
 * Focus intent - describes WHY the focus changed.
 * This allows components to respond appropriately:
 * - 'keyboard': User explicitly navigated via keyboard (Cmd+1/2/3, Tab, Arrow keys)
 * - 'click': User clicked within a zone
 * - 'programmatic': Code triggered the focus change (e.g., search activation)
 */
export type FocusIntent = 'keyboard' | 'click' | 'programmatic'

/**
 * Options for focusZone calls
 */
export interface FocusZoneOptions {
  /** Why the focus is changing - affects default moveFocus behavior */
  intent?: FocusIntent
  /** Whether to move DOM focus to the zone. Defaults: keyboard=true, click=false, programmatic=true */
  moveFocus?: boolean
}

const ZONE_ORDER: FocusZoneId[] = ['sidebar', 'navigator', 'chat']

interface FocusZone {
  id: FocusZoneId
  ref: React.RefObject<HTMLElement>
  focusFirst?: () => void // Optional: custom focus behavior
}

function hasRequest(zones: ReadonlyMap<FocusZoneId, FocusZone>) {
  return !!zones.get('chat')?.ref.current?.querySelector('[data-structured-input]')
}

function isReachable(element: HTMLElement) {
  return !element.closest('[inert], [aria-hidden="true"]')
    && element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
}

function getNavigationZoneIds(zones: ReadonlyMap<FocusZoneId, FocusZone>): FocusZoneId[] {
  // Preserve ordinary composer navigation. A request can coexist with
  // mounted but collapsed lists and inactive workspace tabs.
  const pending = hasRequest(zones)
  return ZONE_ORDER.filter((id) => {
    const element = zones.get(id)?.ref.current
    return element?.isConnected && (!pending || isReachable(element))
  })
}

function getAdjacentZoneId(
  currentZone: FocusZoneId | null,
  direction: 1 | -1,
  zones: ReadonlyMap<FocusZoneId, FocusZone>,
): FocusZoneId | null {
  const zoneIds = getNavigationZoneIds(zones)
  if (zoneIds.length === 0) return null

  const currentIndex = zoneIds.indexOf(currentZone as FocusZoneId)
  const baseIndex = currentIndex === -1
    ? direction === 1 ? 0 : zoneIds.length - 1
    : currentIndex + direction
  return zoneIds[(baseIndex + zoneIds.length) % zoneIds.length] ?? null
}

function getDomFocusZone(): FocusZoneId | null {
  if (typeof document === 'undefined') return null
  const zone = document.activeElement?.closest<HTMLElement>('[data-focus-zone]')?.getAttribute('data-focus-zone')
  return ZONE_ORDER.includes(zone as FocusZoneId) ? zone as FocusZoneId : null
}

/**
 * Focus state - tracks both the active zone and the intent behind the change
 */
interface FocusState {
  zone: FocusZoneId | null
  intent: FocusIntent | null
  shouldMoveDOMFocus: boolean
}

interface FocusContextValue {
  /** Currently focused zone */
  currentZone: FocusZoneId | null
  /** Current focus state with intent information */
  focusState: FocusState
  /** Register a zone (call on mount) */
  registerZone: (zone: FocusZone) => void
  /** Unregister a zone (call on unmount) */
  unregisterZone: (id: FocusZoneId) => void
  /** Focus a specific zone with optional intent/moveFocus control */
  focusZone: (id: FocusZoneId, options?: FocusZoneOptions) => void
  /** Focus next zone (Tab) */
  focusNextZone: () => void
  /** Focus previous zone (Shift+Tab) */
  focusPreviousZone: () => void
  /** Check if a zone is focused */
  isZoneFocused: (id: FocusZoneId) => boolean
}

interface FocusActionsContextValue {
  canCycleZones: () => boolean
  /** Register a zone (call on mount) */
  registerZone: (zone: FocusZone) => void
  /** Unregister a zone (call on unmount) */
  unregisterZone: (id: FocusZoneId) => void
  /** Focus a specific zone with optional intent/moveFocus control */
  focusZone: (id: FocusZoneId, options?: FocusZoneOptions) => void
  /** Focus next zone (Tab) */
  focusNextZone: () => void
  /** Focus previous zone (Shift+Tab) */
  focusPreviousZone: () => void
}

const FocusContext = createContext<FocusContextValue | null>(null)
const FocusActionsContext = createContext<FocusActionsContextValue | null>(null)

export function FocusProvider({ children }: { children: React.ReactNode }) {
  const [focusState, setFocusState] = useState<FocusState>({
    zone: null,
    intent: null,
    shouldMoveDOMFocus: false,
  })
  const focusStateRef = useRef(focusState)
  focusStateRef.current = focusState
  const zonesRef = useRef<Map<FocusZoneId, FocusZone>>(new Map())

  const registerZone = useCallback((zone: FocusZone) => {
    zonesRef.current.set(zone.id, zone)
  }, [])

  const unregisterZone = useCallback((id: FocusZoneId) => {
    zonesRef.current.delete(id)
  }, [])

  const focusZone = useCallback((id: FocusZoneId, options?: FocusZoneOptions) => {
    const zone = zonesRef.current.get(id)
    if (!zone?.ref.current?.isConnected) return

    if (options?.intent === 'keyboard' && hasRequest(zonesRef.current) && !isReachable(zone.ref.current)) return

    const intent = options?.intent ?? 'programmatic'
    // Default behavior: keyboard navigation moves focus, clicks don't
    const shouldMoveFocus = options?.moveFocus ?? (intent === 'keyboard' || intent === 'programmatic')

    setFocusState({
      zone: id,
      intent,
      shouldMoveDOMFocus: shouldMoveFocus,
    })

    // Sync to keybinding context for when-clause evaluation
    setCurrentZone(id)

    // Only move DOM focus if explicitly requested
    if (shouldMoveFocus) {
      // Only explicit keyboard navigation should enter an approval prompt.
      const request = intent === 'keyboard' && id === 'chat'
        ? zone.ref.current.querySelector<HTMLElement>('[data-structured-input]')
        : null
      if (request) {
        request.focus()
      } else if (zone.focusFirst) {
        zone.focusFirst()
      } else if (zone.ref.current) {
        zone.ref.current.focus()
      }
      // Reset shouldMoveDOMFocus after focus is moved - "consume" the intent
      // This prevents effects from re-triggering on data changes
      // Use setTimeout(0) to ensure subscribers see true first, then false
      setTimeout(() => {
        setFocusState(prev => ({ ...prev, shouldMoveDOMFocus: false }))
      }, 0)
    }
  }, [])

  // Decline the action before the registry prevents native Tab at a card edge.
  const canCycleZones = useCallback(() => {
    if (!document.activeElement?.closest('[data-structured-input]')) return true
    return getNavigationZoneIds(zonesRef.current).some(id => id !== 'chat')
  }, [])

  const focusNextZone = useCallback(() => {
    const currentZone = getDomFocusZone() ?? focusStateRef.current.zone
    // Replacing the composer unmounts the focused editor. Wait for Tab
    // before moving focus, and only look inside the registered chat panel.
    if (document.activeElement === document.body
      && hasRequest(zonesRef.current)) {
      focusZone('chat', { intent: 'keyboard' })
      return
    }
    const nextZone = getAdjacentZoneId(currentZone, 1, zonesRef.current)
    if (!nextZone) return
    // Tab navigation is explicit keyboard intent - always move focus
    focusZone(nextZone, { intent: 'keyboard', moveFocus: true })
  }, [focusZone])

  const focusPreviousZone = useCallback(() => {
    const currentZone = getDomFocusZone() ?? focusStateRef.current.zone
    const previousZone = getAdjacentZoneId(currentZone, -1, zonesRef.current)
    if (!previousZone) return
    // Shift+Tab navigation is explicit keyboard intent - always move focus
    focusZone(previousZone, { intent: 'keyboard', moveFocus: true })
  }, [focusZone])

  const isZoneFocused = useCallback((id: FocusZoneId) => {
    return focusState.zone === id
  }, [focusState.zone])

  // NOTE: Removed automatic focusin tracking - it caused cascading re-renders
  // across all mounted tabs (250-780ms per focus change). Focus state now only
  // changes via explicit focusZone() calls (keyboard shortcuts Cmd+1/2/3, Tab).
  // Components that need to focus on session change should use session?.id as
  // the effect dependency instead of isFocused.

  const actionsValue = useMemo<FocusActionsContextValue>(() => ({
    canCycleZones,
    registerZone,
    unregisterZone,
    focusZone,
    focusNextZone,
    focusPreviousZone,
  }), [
    canCycleZones,
    registerZone,
    unregisterZone,
    focusZone,
    focusNextZone,
    focusPreviousZone,
  ])

  const value = useMemo<FocusContextValue>(() => ({
    currentZone: focusState.zone,
    focusState,
    registerZone,
    unregisterZone,
    focusZone,
    focusNextZone,
    focusPreviousZone,
    isZoneFocused,
  }), [
    focusState,
    registerZone,
    unregisterZone,
    focusZone,
    focusNextZone,
    focusPreviousZone,
    isZoneFocused,
  ])

  return (
    <FocusActionsContext.Provider value={actionsValue}>
      <FocusContext.Provider value={value}>
        {children}
      </FocusContext.Provider>
    </FocusActionsContext.Provider>
  )
}

export function useFocusContext() {
  const context = useContext(FocusContext)
  if (!context) {
    throw new Error('useFocusContext must be used within a FocusProvider')
  }
  return context
}

export function useFocusActions() {
  const context = useContext(FocusActionsContext)
  if (!context) {
    throw new Error('useFocusActions must be used within a FocusProvider')
  }
  return context
}
