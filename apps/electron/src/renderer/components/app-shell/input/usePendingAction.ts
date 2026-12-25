import { useEffect, useRef, useState } from 'react'

/** Guard events that arrive before React commits disabled controls. */
export function usePendingAction<Args extends unknown[]>(
  action: (...args: Args) => void | Promise<void>,
  active = true,
) {
  const inFlight = useRef<symbol | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<{ reason: string; args: Args } | null>(null)

  // A late stop failure must not offer to interrupt the next turn.
  useEffect(() => {
    if (active) return
    inFlight.current = null
    setPending(false)
    setFailure(null)
  }, [active])

  async function run(...args: Args) {
    if (!active || inFlight.current) return
    const attempt = Symbol()
    inFlight.current = attempt
    setPending(true)
    setFailure(null)
    try {
      await action(...args)
    } catch (error) {
      if (inFlight.current !== attempt) return
      setFailure({ reason: error instanceof Error ? error.message : String(error), args })
    } finally {
      if (inFlight.current === attempt) {
        inFlight.current = null
        setPending(false)
      }
    }
  }

  return { run, pending, failure }
}
