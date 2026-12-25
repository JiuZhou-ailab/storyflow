// input: Focused panel route and a selected global conversation hit
// output: A transcript query scoped to the destination
// pos: Keeps global navigation independent of session-list filters
import { useEffect } from 'react'
import { useAtom } from 'jotai'
import { sessionSearchTargetAtom } from '@/atoms/session-list-search'
import { hasOpenOverlay } from '@/lib/overlay-detection'

export function useSessionSearchTarget(workspaceId: string | null | undefined, focusedSessionId: string | null) {
  const [target, setTarget] = useAtom(sessionSearchTargetAtom)
  const active = target !== null && target.workspaceId === workspaceId && target.sessionId === focusedSessionId

  useEffect(() => {
    if (!active) return
    const close = () => setTarget(current => current === target ? null : current)
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || hasOpenOverlay()) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    window.addEventListener('keydown', handleKey, true)
    return () => {
      window.removeEventListener('keydown', handleKey, true)
      close()
    }
  }, [active, target, setTarget])

  return { active, setTarget }
}
