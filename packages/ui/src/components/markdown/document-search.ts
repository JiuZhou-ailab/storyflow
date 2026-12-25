// input: Source-line Search Hit, current source, and the editor's own Markdown parser
// output: Verified ProseMirror selection or an explicit stale/non-visible result
// pos: Translates source coordinates at the document representation boundary

import type { Node } from '@tiptap/pm/model'
import { ChangeSet } from '@tiptap/pm/changeset'
import { Transform } from '@tiptap/pm/transform'

export interface DocumentSearchTarget {
  requestId: string
  lineNumber: number
  query: string
  snippet: string
}

export interface DocumentSearchLocation {
  status: 'located' | 'relocated' | 'missing' | 'not-visible'
  from?: number
  to?: number
  /** Context captured at the time the search result was selected. */
  anchor?: DocumentSearchAnchor
}

export interface DocumentSearchAnchor {
  match: string
  before: string
  after: string
}

const SEARCH_ANCHOR_CONTEXT = 96

function makeAnchor(source: string, from: number, to: number): DocumentSearchAnchor {
  return {
    match: source.slice(from, to),
    before: source.slice(Math.max(0, from - SEARCH_ANCHOR_CONTEXT), from),
    after: source.slice(to, to + SEARCH_ANCHOR_CONTEXT),
  }
}

/** Whether the selected occurrence still exists after edits to the source. */
export function hasSearchAnchor(source: string, anchor?: DocumentSearchAnchor): boolean {
  if (!anchor) return false
  if (!anchor.match) return false
  const pattern = new RegExp(anchor.match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  for (const match of source.matchAll(pattern)) {
    const from = match.index!
    const to = from + match[0].length
    const beforeWindow = source.slice(Math.max(0, from - anchor.before.length - SEARCH_ANCHOR_CONTEXT), from)
    const afterWindow = source.slice(to, to + anchor.after.length + SEARCH_ANCHOR_CONTEXT)
    const beforeMatches = !anchor.before || beforeWindow.includes(anchor.before)
    const afterMatches = !anchor.after || afterWindow.includes(anchor.after)
    if (beforeMatches && afterMatches) return true
  }
  return false
}

/** Carry a selected source range through one content change. */
export function mapSearchLocation(
  previous: string,
  next: string,
  location?: DocumentSearchLocation,
): DocumentSearchLocation | undefined {
  if (!location || location.status === 'not-visible') return location
  // A missed search has no tracked occurrence and must never be revived by
  // later typing. A previously selected occurrence keeps its range while it is
  // missing so an undo that restores that exact range can restore the status.
  if (location.status === 'missing' && (!location.anchor?.match || location.from === undefined || location.to === undefined)) return location
  if (location.from === undefined || location.to === undefined || previous === next) return location

  let prefix = 0
  const commonLength = Math.min(previous.length, next.length)
  while (prefix < commonLength && previous[prefix] === next[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < previous.length - prefix
    && suffix < next.length - prefix
    && previous[previous.length - suffix - 1] === next[next.length - suffix - 1]
  ) suffix += 1

  const oldEnd = previous.length - suffix
  const newEnd = next.length - suffix
  const oldChangedLength = oldEnd - prefix
  const delta = (newEnd - prefix) - oldChangedLength
  const { from, to } = location

  // An insertion at either edge is outside the hit. Any replacement or
  // deletion touching a matched character invalidates this exact occurrence.
  const restoreAt = prefix
  if (location.status === 'missing' && location.anchor?.match
    && next.slice(restoreAt, restoreAt + location.anchor.match.length) === location.anchor.match) {
    return { ...location, status: 'located', from: restoreAt, to: restoreAt + location.anchor.match.length }
  }
  if (oldChangedLength === 0) {
    if (prefix <= from) return { ...location, from: from + delta, to: to + delta }
    if (prefix >= to) return location
    return { ...location, status: 'missing', from: undefined, to: undefined }
  }
  if (oldEnd <= from) return { ...location, from: from + delta, to: to + delta }
  if (prefix >= to) return location
  return { ...location, status: 'missing' }
}

export function locateSourceSearch(source: string, target: DocumentSearchTarget): DocumentSearchLocation {
  const query = target.query.trim().replace(/\s+/g, ' ')
  if (!query) return { status: 'missing' }
  // RegExp keeps offsets in the original string even for Unicode case folding.
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const matches = [...source.matchAll(pattern)]
  if (!matches.length) return { status: 'missing' }
  const lines = source.split('\n')
  const line = lines[target.lineNumber - 1]
  const start = lines.slice(0, target.lineNumber - 1).reduce((sum, value) => sum + value.length + 1, 0)
  const snippet = target.snippet.replace(/^\.\.\.|\.\.\.$/g, '').replace(/\s+/g, ' ').trim()
  const original = Number.isInteger(target.lineNumber) && target.lineNumber > 0 && line !== undefined
    && (!snippet || line.replace(/\s+/g, ' ').includes(snippet))
    ? matches.find(match => match.index! >= start && match.index! + match[0].length <= start + line.length)
    : undefined
  const match = original ?? matches[0]!
  return {
    status: original ? 'located' : 'relocated',
    from: match.index!,
    to: match.index! + match[0].length,
    anchor: makeAnchor(source, match.index!, match.index! + match[0].length),
  }

}

export function locateDocumentSearch(
  source: string,
  target: DocumentSearchTarget,
  doc: Node,
  parse: (source: string) => Node,
): DocumentSearchLocation {
  const location = locateSourceSearch(source, target)
  if (location.from === undefined || location.to === undefined) return location
  const fromSource = location.from
  const toSource = location.to
  const matchedText = source.slice(fromSource, toSource)

  // Parse ephemeral markers with the SAME parser, then remove them. Accept the
  // mapping only if removing them reconstructs the current document through the match.
  // This handles nested Markdown without guessing source-line → visual-line ratios.
  const marker = `search${crypto.randomUUID().replaceAll('-', '')}`
  const begin = `${marker}a`
  const end = `${marker}b`
  const marked = parse(source.slice(0, fromSource) + begin + source.slice(fromSource, toSource) + end + source.slice(toSource))
  let from: number | undefined
  let to: number | undefined
  marked.descendants((node, pos) => {
    if (!node.isText) return
    const a = node.text!.indexOf(begin)
    const b = node.text!.indexOf(end)
    if (a >= 0) from = pos + a
    if (b >= 0) to = pos + b
  })
  if (from === undefined || to === undefined || from >= to) return { status: 'not-visible' }
  const restored = new Transform(marked).delete(to, to + end.length).delete(from, from + begin.length).doc
  to -= begin.length
  // Editor plugins may add a trailing paragraph after a list. Differences beyond
  // the match cannot change its coordinates; differences before it invalidate them.
  const difference = restored.content.findDiffStart(doc.content)
  if (difference !== null && difference < to) {
    // Markers can turn a shortcut reference into literal brackets or change an
    // autolink's href. Reuse the editor's diff engine to map only unchanged text;
    // never accept a replacement that overlaps the requested range.
    const transform = new Transform(restored).replaceWith(0, restored.content.size, doc.content)
    const changes = ChangeSet.create(restored).addSteps(doc, transform.mapping.maps, null).changes
    if (changes.some(change => change.fromA < to! && change.toA > from!)) return { status: 'not-visible' }
    const offset = changes.filter(change => change.toA <= from!).reduce((sum, change) => sum + (change.toB - change.fromB) - (change.toA - change.fromA), 0)
    from += offset
    to += offset
  }
  if (to > doc.content.size || doc.textBetween(from, to) !== matchedText) return { status: 'not-visible' }
  return { ...location, from, to }
}
