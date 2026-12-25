// input: Source text, edit capability, line wrapping and an optional source Search Hit
// output: Plain text input with a non-copyable line gutter and source selection
// pos: File view only; content ownership and persistence belong to its caller
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { locateSourceSearch, type DocumentSearchLocation, type DocumentSearchTarget } from '@craft-agent/ui'
import { cn } from '@/lib/utils'

// The first attempt consumes the jump, even on a miss. A hidden Markdown
// match still needs its first attempt in source view. Keep offsets in source units.
export type DocumentSearchRequest = DocumentSearchTarget & {
  result?: DocumentSearchLocation
  onResult: (result: DocumentSearchLocation) => void
  onContentChange?: (previous: string, next: string) => void
}

export function useSourceSearch(content: string, target?: DocumentSearchRequest) {
  return useMemo(() => target ? locateSourceSearch(content, target) : undefined, [content, target])
}

export function searchNotice(content: string, location?: DocumentSearchLocation, result?: DocumentSearchLocation) {
  if (!result) return location?.status
  // The owning document state advances this result through every content
  // change. Its status is the source of truth across remounts.
  if (result.status === 'missing' || result.status === 'not-visible') return result.status
  if (result.match !== undefined && location?.from !== undefined && location.to !== undefined
    && content.slice(location.from, location.to) === result.match) return 'located'
  if (result.match !== undefined && result.from !== undefined && result.to !== undefined
    && content.slice(result.from, result.to) !== result.match) return 'missing'
  return 'located'
}

export type SourcePositions = Map<string, {
  start: number
  end: number
  direction: HTMLTextAreaElement['selectionDirection']
  scrollTop: number
  scrollLeft: number
}>

export function TextSource({ positions, content, onChange, searchTarget, label, wrap = false }: {
  positions?: SourcePositions
  content: string
  onChange?: (content: string) => void
  searchTarget?: DocumentSearchRequest
  label: string
  /** Wrap long lines. Meant for prose; code keeps its columns. */
  wrap?: boolean
}) {
  const { t } = useTranslation()
  const input = useRef<HTMLTextAreaElement>(null)
  const gutter = useRef<HTMLDivElement>(null)
  const previousContent = useRef(content)
  useEffect(() => {
    if (previousContent.current !== content) {
      searchTarget?.onContentChange?.(previousContent.current, content)
      previousContent.current = content
    }
  }, [content, searchTarget])
  // The document key remounts the textarea before React can overwrite its selection.
  // Restore without focus, before any explicit search request below.
  useLayoutEffect(() => {
    const element = input.current
    if (!positions || !element) return
    const saved = positions.get(label)
    if (saved) {
      element.setSelectionRange(saved.start, saved.end, saved.direction)
      element.scrollTop = saved.scrollTop
      element.scrollLeft = saved.scrollLeft
      if (gutter.current) gutter.current.scrollTop = element.scrollTop
    }
    return () => {
      positions.set(label, {
        start: element.selectionStart,
        end: element.selectionEnd,
        direction: element.selectionDirection,
        scrollTop: element.scrollTop,
        scrollLeft: element.scrollLeft,
      })
    }
  }, [positions, label])

  const lines = useMemo(() => content.split('\n'), [content])
  const location = useSourceSearch(content, searchTarget)
  useEffect(() => {
    if (!searchTarget || !location || !input.current) return
    if (searchTarget.result && searchTarget.result.status !== 'not-visible') return
    searchTarget.onResult(location)
    if (location.from === undefined || location.to === undefined) return
    input.current.focus()
    input.current.setSelectionRange(location.from, location.to)
    const before = content.slice(0, location.from).split('\n')
    const style = getComputedStyle(input.current)
    let top = parseFloat(style.paddingTop) + (before.length - 1) * parseFloat(style.lineHeight)
    const row = wrap ? gutter.current?.children[before.length - 1]?.lastChild : null
    if (row && gutter.current) {
      const range = document.createRange()
      range.setStart(row, before.at(-1)!.length)
      top = range.getBoundingClientRect().top - gutter.current.getBoundingClientRect().top + gutter.current.scrollTop
    }
    input.current.scrollTop = Math.max(0, top - input.current.clientHeight / 2)
    if (gutter.current) gutter.current.scrollTop = input.current.scrollTop
  }, [searchTarget, location])
  const status = searchNotice(content, location, searchTarget?.result)
  // Wrapped rows have no fixed height, so the wrapping gutter lays the same text out
  // invisibly under the input: equal padding and scrollbars keep both in step.
  const gutterWidth = `calc(${String(lines.length).length}ch + 1.5rem)`
  const rowStyle = { paddingLeft: `calc(${gutterWidth} + 0.75rem)`, paddingRight: '0.75rem' }
  return <div className="flex h-full min-h-0 flex-col" data-document-search-state={status}>
    {status && status !== 'located' && <div role="status" className="px-3 py-1 text-xs text-muted-foreground">{t(`globalSearch.location.${status}`)}</div>}
    <div className="relative flex min-h-0 flex-1 font-mono text-sm leading-6">
      {wrap ? <>
        <div aria-hidden="true" className="absolute inset-y-0 left-0 border-r border-border/40" style={{ width: gutterWidth }} />
        <div ref={gutter} aria-hidden="true" data-testid="text-source-gutter" className="invisible absolute inset-0 select-none overflow-y-scroll py-3">
          {lines.map((line, index) => <div key={index} className="relative whitespace-pre-wrap break-words" style={rowStyle}>
            <span className="visible absolute left-0 pr-3 text-right text-muted-foreground" style={{ width: gutterWidth }}>{index + 1}</span>
            {line || '\u200B'}
          </div>)}
        </div>
      </> : <div ref={gutter} aria-hidden="true" className="select-none overflow-hidden whitespace-pre border-r border-border/40 px-3 py-3 text-right text-muted-foreground">{lines.map((_, index) => index + 1).join('\n')}</div>}
      <textarea ref={input} data-testid="text-source" aria-label={label} value={content}
        readOnly={!onChange} onChange={event => onChange?.(event.target.value)}
        onScroll={event => { if (gutter.current) gutter.current.scrollTop = event.currentTarget.scrollTop }}
        spellCheck={false} autoCorrect="off" autoCapitalize="off" wrap={wrap ? 'soft' : 'off'}
        style={wrap ? rowStyle : undefined}
        className={cn('min-w-0 flex-1 resize-none bg-transparent font-mono text-sm leading-6 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
          wrap ? 'relative overflow-y-scroll py-3' : 'overflow-auto p-3')} />
    </div>
  </div>
}
