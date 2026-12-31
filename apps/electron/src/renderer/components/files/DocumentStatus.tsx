// input: Document status and optional character count
// output: Shared status and manuscript character totals for writing and source views
// pos: Presentation only, independent of document persistence

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

export function countMarkdownTextCharacters(markdown: string): number {
  const text = markdown
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, ''))
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~]/g, '')

  return countTextCharacters(text)
}

export function countTextCharacters(text: string) {
  const foldedText = text.replace(/(?:\u2026+|\.{3,})/gu, '…')
  return Array.from(foldedText).filter(character => !/\s/u.test(character)).length
}

export function DocumentStatus({ status, count }: { status?: ReactNode; count?: number }) {
  const { t } = useTranslation()
  return <>
    {status}
    {status && count !== undefined && <span aria-hidden="true" className="opacity-45">·</span>}
    {count !== undefined && <span>{t('writing.totalCharacters', { count })}</span>}
  </>
}
