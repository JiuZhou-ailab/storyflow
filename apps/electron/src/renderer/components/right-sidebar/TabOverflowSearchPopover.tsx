// input: Ordered open tab items, active tab id, dirty state, and activation/close callbacks
// output: Overflow trigger button with searchable keyboard-navigable tab overview popover
// pos: Subcomponent of WorkspaceTabStrip for >N open tabs without losing tab access

import * as React from 'react'
import { Check, ChevronDown, FileText, Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@craft-agent/ui/tooltip'
import { filterTabItems, type WorkspaceTabItem } from './tab-strip-model'

export interface TabOverflowSearchPopoverProps {
  items: readonly WorkspaceTabItem[]
  activeId: string | null
  dirtyIds?: ReadonlySet<string>
  onActivate: (item: WorkspaceTabItem) => void
  onClose: (id: string) => void | Promise<void>
}

export function TabOverflowSearchPopover({
  items,
  activeId,
  dirtyIds,
  onActivate,
  onClose,
}: TabOverflowSearchPopoverProps) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [highlightedIndex, setHighlightedIndex] = React.useState(0)
  const listId = React.useId()
  const optionId = (id: string) => `${listId}-${encodeURIComponent(id)}`
  const listRef = React.useRef<HTMLDivElement>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)

  const filteredItems = React.useMemo(
    () => filterTabItems(items, query),
    [items, query],
  )

  React.useEffect(() => {
    if (!open) {
      setQuery('')
      setHighlightedIndex(0)
      return
    }
    const activeIndex = filteredItems.findIndex((item) => item.id === activeId)
    setHighlightedIndex(activeIndex >= 0 ? activeIndex : 0)
  }, [open, activeId]) // eslint-disable-line react-hooks/exhaustive-deps -- reset highlight when opening

  React.useEffect(() => {
    setHighlightedIndex((prev) => {
      if (filteredItems.length === 0) return 0
      return Math.min(prev, filteredItems.length - 1)
    })
  }, [filteredItems.length])

  React.useEffect(() => {
    if (!open || !listRef.current) return
    const highlighted = listRef.current.querySelector('[data-tab-overflow-highlighted="true"]')
    highlighted?.scrollIntoView({ block: 'nearest' })
  }, [highlightedIndex, open, filteredItems.length])

  const triggerLabel = t('tabStrip.allTabs', { count: items.length, defaultValue: `All tabs (${items.length})` })

  const handleSelect = (item: WorkspaceTabItem) => {
    onActivate(item)
    setOpen(false)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'ArrowDown') {
      if (filteredItems.length === 0) return
      event.preventDefault()
      setHighlightedIndex((prev) => (prev + 1) % filteredItems.length)
      return
    }
    if (event.key === 'ArrowUp') {
      if (filteredItems.length === 0) return
      event.preventDefault()
      setHighlightedIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length)
      return
    }
    if (event.key === 'Enter') {
      const selected = filteredItems[highlightedIndex]
      if (!selected) return
      event.preventDefault()
      handleSelect(selected)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="tab-overflow-trigger"
              aria-label={triggerLabel}
              aria-expanded={open}
              className={cn(
                'titlebar-no-drag inline-flex h-full shrink-0 items-center gap-1 border-l border-foreground/[0.08] px-2 text-[11px] font-medium text-foreground/75 transition-colors',
                'hover:bg-foreground/[0.04] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
                open && 'bg-foreground/[0.07] text-foreground',
              )}
            >
              <span className="tabular-nums">{items.length}</span>
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{triggerLabel}</TooltipContent>
      </Tooltip>

      <PopoverContent
        align="end"
        sideOffset={4}
        data-testid="tab-overflow-popover"
        className="w-72 p-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          inputRef.current?.focus()
        }}
      >
        <div className="flex items-center gap-2 border-b border-foreground/[0.08] px-2.5 py-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            data-testid="tab-overflow-search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listId}
            aria-activedescendant={filteredItems[highlightedIndex] ? optionId(filteredItems[highlightedIndex].id) : undefined}
            aria-label={t('tabStrip.searchTabs', 'Search open tabs...')}
            placeholder={t('tabStrip.searchTabs', 'Search open tabs...')}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setHighlightedIndex(0)
            }}
            onKeyDown={handleKeyDown}
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              aria-label={t('common.clear', 'Clear')}
              onClick={() => {
                setQuery('')
                setHighlightedIndex(0)
                inputRef.current?.focus()
              }}
              className="inline-flex h-4 w-4 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          ) : null}
        </div>

        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={triggerLabel}
          className="max-h-72 overflow-y-auto p-1"
        >
          {filteredItems.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              {t('common.noResultsFound')}
            </div>
          ) : (
            filteredItems.map((item, index) => {
              const active = item.id === activeId
              const highlighted = index === highlightedIndex
              const isDirty = Boolean(item.dirty || dirtyIds?.has(item.id))

              return (
                <div
                  key={item.id}
                  id={optionId(item.id)}
                  role="option"
                  aria-selected={highlighted}
                  aria-current={active ? 'page' : undefined}
                  data-tab-overflow-item={item.id}
                  data-tab-overflow-highlighted={highlighted ? 'true' : 'false'}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  className={cn(
                    'group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors',
                    highlighted ? 'bg-foreground/[0.06]' : 'hover:bg-foreground/[0.04]',
                    active && 'font-medium text-foreground',
                  )}
                  onClick={() => handleSelect(item)}
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" strokeWidth={1.8} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate">{item.title}</span>
                      {isDirty ? (
                        <span
                          data-testid="tab-overflow-dirty-dot"
                          aria-label={t('common.unsavedChanges')}
                          title={t('common.unsavedChanges')}
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-info"
                        />
                      ) : null}
                    </div>
                    {item.subtitle && item.subtitle !== item.title ? (
                      <div className="truncate text-[11px] text-muted-foreground">{item.subtitle}</div>
                    ) : null}
                  </div>
                  {active ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-foreground/75" />
                  ) : null}
                  <button
                    type="button"
                    aria-label={`${t('common.close')} ${item.title}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      void onClose(item.id)
                    }}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-foreground/55 opacity-0 transition-opacity hover:bg-foreground/[0.08] hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
