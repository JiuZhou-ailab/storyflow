/**
 * LabelValuePopover - Popover for editing a label's typed value or removing it.
 *
 * Opens when clicking a LabelBadge. Shows:
 * - Value editor input adapted to the label's valueType (number/string/date)
 * - "Remove" button to detach the label from the session
 *
 * Value changes are committed on Enter or dismissal; Escape cancels and closes.
 * Boolean labels (no valueType) show only the remove button.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Trash2, CalendarDays } from 'lucide-react'
import { Popover, PopoverTrigger, PopoverContent } from './popover'
import { Calendar } from './calendar'
import { cn } from '@/lib/utils'
import { parseDate } from 'chrono-node'
import { format, parse } from 'date-fns'
import { dispatchFocusInputEvent } from '@/components/app-shell/input/focus-input-events'
import type { LabelConfig } from '@craft-agent/shared/labels'

export interface LabelValuePopoverProps {
  /** Label configuration (color, name, valueType) */
  label: LabelConfig
  /** Current raw value string */
  value?: string
  /** Called when user commits a new value (Enter or dismissal) */
  onValueChange?: (newValue: string | undefined) => void
  /** Called when user clicks "Remove" */
  onRemove?: () => void
  /** Controlled open state */
  open: boolean
  /** Open state change handler */
  onOpenChange: (open: boolean) => void
  /** Session identifier for scoped focus restoration */
  sessionId?: string
  /** The trigger element (typically a LabelBadge) */
  children: React.ReactNode
}

export function LabelValuePopover({
  label,
  value,
  onValueChange,
  onRemove,
  open,
  onOpenChange,
  sessionId,
  children,
}: LabelValuePopoverProps) {
  const { t } = useTranslation()
  // Local draft value — resets to prop value when popover opens
  const [draft, setDraft] = React.useState(value ?? '')
  // Whether the inline calendar picker is visible (date labels only)
  const [calendarOpen, setCalendarOpen] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const removeButtonRef = React.useRef<HTMLButtonElement>(null)
  const calendarTriggerRef = React.useRef<HTMLButtonElement>(null)

  const edited = React.useRef(false)
  const closing = React.useRef(false)
  const removePress = React.useRef<AbortController | null>(null)
  const draftRef = React.useRef(draft)
  const parsedDateRef = React.useRef<Date | null>(null)
  const valueChangeRef = React.useRef(onValueChange)
  const removeRef = React.useRef(onRemove)
  const openRef = React.useRef(open)
  const closeRef = React.useRef<(reason: 'save' | 'confirm' | 'remove' | 'cancel') => void>(() => {})

  draftRef.current = draft
  valueChangeRef.current = onValueChange
  removeRef.current = onRemove
  openRef.current = open

  // Sync draft when popover opens or value prop changes.
  // For date labels with an existing YYYY-MM-DD value, show a human-readable form.
  React.useEffect(() => {
    if (open) {
      closing.current = false
      edited.current = false
      setCalendarOpen(false)
      if (label.valueType === 'date' && value) {
        try {
          const parsed = parse(value, 'yyyy-MM-dd', new Date())
          const formatted = format(parsed, 'MMMM d, yyyy')
          draftRef.current = formatted
          setDraft(formatted)
        } catch {
          draftRef.current = value
          setDraft(value)
        }
      } else {
        draftRef.current = value ?? ''
        setDraft(value ?? '')
      }
    }
    return () => removePress.current?.abort()
  }, [open, value, label.valueType])

  /** Move focus into the popover when it opens.
   *  Labels with valueType → focus the value input; boolean labels → focus remove button.
   *  Prevents Radix default so we control exactly what gets focused. */
  const handleOpenAutoFocus = React.useCallback((e: Event) => {
    e.preventDefault()
    if (label.valueType) {
      inputRef.current?.focus()
    } else {
      removeButtonRef.current?.focus()
    }
  }, [label.valueType])

  /** Restore focus to chat input after popover closes.
   *  Matches the pattern used in ActiveOptionBadges. */
  const handleCloseAutoFocus = React.useCallback((e: Event) => {
    e.preventDefault()
    window.dispatchEvent(new CustomEvent('craft:focus-input', {
      detail: { sessionId }
    }))
  }, [sessionId])

  /**
   * For date labels: parse the draft text with chrono-node to get a resolved Date.
   * Returns null if the text can't be parsed as a date.
   */
  const parsedDate = React.useMemo(() => {
    if (label.valueType !== 'date' || !draft.trim()) return null
    return parseDate(draft.trim())
  }, [label.valueType, draft])
  parsedDateRef.current = parsedDate

  // The date to highlight in the calendar: prefer the live-parsed draft,
  // fall back to the committed value prop (YYYY-MM-DD format).
  const calendarDate = React.useMemo(() => {
    if (parsedDate) return parsedDate
    if (label.valueType === 'date' && value) {
      try {
        return parse(value, 'yyyy-MM-dd', new Date())
      } catch {
        return undefined
      }
    }
    return undefined
  }, [parsedDate, label.valueType, value])

  /**
   * Chrono accepts useful shorthand such as "Feb 1", while also resolving
   * prefixes that are still being typed. Keep the latter as a draft when a
   * normal dismissal or session unmount saves the popover.
   */
  function isCompleteDateDraft(text: string): boolean {
    const trimmed = text.trim()
    if (!trimmed) return true
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return true
    if (/^\d{4}(?:-\d{0,2})?$/.test(trimmed) || /^\d{4}-\d{2}-\d$/.test(trimmed)) return false
    // A year after a month and day is incomplete until all four digits are
    // present, whether or not the user typed a comma.
    if (/^[A-Za-z]+\.?\s+\d{1,2}(?:,\s*|\s+)\d{1,3}$/.test(trimmed)) return false
    return Boolean(parsedDateRef.current)
  }

  // Focus can move inside the editor before a click (especially Remove).
  // Only dismissal decides whether to persist the draft.
  function close(reason: 'save' | 'confirm' | 'remove' | 'cancel') {
    if (closing.current) return
    closing.current = true
    openRef.current = false
    if (reason === 'remove') {
      removeRef.current?.()
    } else if ((reason === 'save' || reason === 'confirm') && edited.current) {
      const trimmed = draftRef.current.trim()
      if (label.valueType !== 'date' || !trimmed) {
        valueChangeRef.current?.(trimmed || undefined)
      } else if (parsedDateRef.current && (reason === 'confirm' || isCompleteDateDraft(trimmed))) {
        valueChangeRef.current?.(format(parsedDateRef.current, 'yyyy-MM-dd'))
      }
    }
    onOpenChange(false)
    if (!sessionId) {
      // A list-row update can unmount the popover before Radix emits
      // onCloseAutoFocus. Restore focus while the current input is mounted.
      dispatchFocusInputEvent({})
    }
  }
  closeRef.current = close

  // A session switch can unmount the popover before Radix sends an outside
  // press. Persist the draft through the callback captured by this instance.
  React.useEffect(() => () => {
    closeRef.current('save')
    removePress.current?.abort()
  }, [])

  // Switching applications blurs the window before a notification can select
  // another session. Text drafts save and close immediately. Date drafts stay
  // open so an unfinished value remains available when the user returns. A
  // later session switch or normal dismissal will save only a complete date.
  React.useEffect(() => {
    if (!open) return
    const handleWindowBlur = () => {
      if (label.valueType === 'date') {
        // A press on Remove may outlive the window blur. Cancel its document
        // listener so a later pointerup cannot remove or save unexpectedly.
        removePress.current?.abort()
        removePress.current = null
        return
      }
      closeRef.current('save')
    }
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [open])

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    edited.current = true
    draftRef.current = e.target.value
    setDraft(e.target.value)
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (label.valueType === 'date' && draft.trim() && !parsedDate) return
      close('confirm')
    } else if (label.valueType === 'date' && e.key === 'ArrowDown') {
      e.preventDefault()
      setCalendarOpen(true)
    }
  }

  return (
    <Popover open={open} onOpenChange={next => next ? onOpenChange(true) : close('save')}>
      <PopoverTrigger asChild>
        {children}
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        className="w-56 p-0"
        onEscapeKeyDown={e => {
          e.preventDefault()
          if (calendarOpen) {
            setCalendarOpen(false)
            requestAnimationFrame(() => calendarTriggerRef.current?.focus())
          } else {
            close('cancel')
          }
        }}
        onOpenAutoFocus={handleOpenAutoFocus}
        onCloseAutoFocus={handleCloseAutoFocus}
        // Portal events still reach the session row. Keep its selection and
        // keyboard navigation handlers from stealing focus or cancelling clicks.
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {/* Date value editor — natural language input with nested calendar popover */}
        {label.valueType === 'date' && (
          <div className="px-1.5 py-1.5 border-b border-border/50">
            {/* Text input with calendar popover trigger on the right */}
            <div className="flex items-center gap-1">
                <input
                  ref={inputRef}
                  type="text"
                  value={draft}
                  onChange={handleChange}
                  onKeyDown={handleKeyDown}
                  placeholder="tomorrow, next friday..."
                  className={cn(
                    'flex-1 h-7 px-2 text-[13px]',
                    'bg-transparent',
                    'text-foreground placeholder:text-foreground/30',
                    'outline-none'
                  )}
                />
                {/* Calendar icon opens a nested popover with the date picker */}
                <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
                  <PopoverTrigger asChild>
                    <button
                      ref={calendarTriggerRef}
                      type="button"
                      aria-label="Select date"
                      className={cn(
                        'flex items-center justify-center w-7 h-7 rounded-[5px]',
                        'hover:bg-foreground/5 transition-colors cursor-pointer',
                        'outline-none',
                        calendarOpen && 'bg-foreground/5'
                      )}
                    >
                      <CalendarDays className="w-3.5 h-3.5 text-foreground/50" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    className="w-[220px] overflow-hidden p-0"
                    side="top"
                    align="end"
                    sideOffset={8}
                    onCloseAutoFocus={event => {
                      event.preventDefault()
                      calendarTriggerRef.current?.focus()
                    }}
                  >
                    <Calendar
                      mode="single"
                      selected={calendarDate}
                      captionLayout="dropdown"
                      defaultMonth={calendarDate}
                      onSelect={(date) => {
                        if (date) {
                          // Selection commits immediately. Dismissal must not write it again.
                          edited.current = false
                          valueChangeRef.current?.(format(date, 'yyyy-MM-dd'))
                          const formatted = format(date, 'MMMM d, yyyy')
                          draftRef.current = formatted
                          setDraft(formatted)
                          setCalendarOpen(false)
                        }
                      }}
                    />
                  </PopoverContent>
                </Popover>
            </div>
            {/* Show the resolved date below the input when parsing succeeds */}
            {parsedDate && (
              <div className="px-2 text-[11px] text-foreground/50">
                {format(parsedDate, 'EEE, MMM d, yyyy')}
              </div>
            )}
          </div>
        )}

        {/* Non-date value editor (number/string) */}
        {label.valueType && label.valueType !== 'date' && (
          <div className="px-1.5 py-1.5 border-b border-border/50">
            <input
              ref={inputRef}
              type={label.valueType === 'number' ? 'number' : 'text'}
              step={label.valueType === 'number' ? 'any' : undefined}
              value={draft}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              placeholder={label.valueType === 'number' ? 'Enter number...' : 'Enter value...'}
              className={cn(
                'w-full h-7 px-2 text-[13px]',
                'bg-transparent',
                'text-foreground placeholder:text-foreground/30',
                'outline-none'
              )}
            />
          </div>
        )}

        {/* Remove action — styled like StyledDropdownMenuItem destructive variant */}
        <div className="p-1">
          <button
            ref={removeButtonRef}
            type="button"
            onPointerDown={e => {
              if (e.button !== 0) return
              // Releasing off the button produces neither a click nor a Radix
              // outside press. Treat that abandoned press as a normal dismissal.
              const button = e.currentTarget
              removePress.current?.abort()
              const press = new AbortController()
              removePress.current = press
              document.addEventListener('pointerup', event => {
                if (event.pointerId !== e.pointerId) return
                press.abort()
                if (!button.contains(event.target as Node)) close('save')
              }, { signal: press.signal, capture: true })
            }}
            onPointerCancel={() => removePress.current?.abort()}
            onClick={() => close('remove')}
            className={cn(
              'w-full flex items-center gap-2 px-2 py-1.5 rounded-[4px]',
              'text-[13px] text-destructive',
              'hover:bg-foreground/[0.03] focus:bg-foreground/[0.03]',
              'transition-colors cursor-pointer outline-none'
            )}
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{t('common.remove')}</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
