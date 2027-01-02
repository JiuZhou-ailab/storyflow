// input: Action controls that belong to one chat message
// output: A fixed-height row revealed while that message is hovered or focused, plus its shared button style
// pos: Shared by user messages and assistant replies; `data-message-actions` is also the arrow-key row marker

import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'

export const MESSAGE_ACTION_BUTTON = cn(
  'flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground transition-colors select-none',
  'hover:bg-foreground/5 hover:text-foreground data-[state=open]:bg-foreground/5 data-[state=open]:text-foreground',
  'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring'
)

/**
 * The message root must carry `group/message`. Only opacity changes, so the transcript never reflows.
 * Hidden actions ignore the pointer, so a click on blank space never triggers one.
 * The actions also stay visible while one of their menus is open, while a copy failure is announced,
 * and on devices that cannot hover. `pinned` holds a control that must never collapse.
 */
export function MessageActions({ children, pinned, className }: {
  children: ReactNode
  pinned?: ReactNode
  className?: string
}) {
  return (
    <div data-message-actions className={cn('flex min-h-7 items-center justify-between gap-3', className)}>
      <div className={cn(
        'flex min-w-0 items-center gap-0.5 opacity-0 pointer-events-none transition-opacity duration-150',
        'group-hover/message:opacity-100 group-has-[:focus-visible]/message:opacity-100',
        'has-[[data-state=open]]:opacity-100 has-[[role=alert]]:opacity-100 [@media(hover:none)]:opacity-100',
        'group-hover/message:pointer-events-auto group-has-[:focus-visible]/message:pointer-events-auto',
        'has-[[data-state=open]]:pointer-events-auto has-[[role=alert]]:pointer-events-auto [@media(hover:none)]:pointer-events-auto'
      )}>
        {children}
      </div>
      {pinned}
    </div>
  )
}
