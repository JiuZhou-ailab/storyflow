// input: Tool messages with live SubagentProgress and the real locale bundles
// output: Proof of the shared progress wording and tool-card visibility
// pos: Rendering contract for foreground subagent progress

import { afterEach, beforeAll, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance, type i18n as I18n } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import type { Message, SubagentProgress } from '@craft-agent/core'
import en from '../../../../../shared/src/i18n/locales/en.json'
import pl from '../../../../../shared/src/i18n/locales/pl.json'
import zhHans from '../../../../../shared/src/i18n/locales/zh-Hans.json'
import { describeSubagentProgress, formatElapsed } from '../subagent-progress'
import { groupMessagesByTurn, type AssistantTurn } from '../turn-utils'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

let TurnCard: typeof import('../TurnCard').TurnCard
beforeAll(async () => { TurnCard = (await import('../TurnCard')).TurnCard })

const NOW = 1_800_000_000_000
const progress: SubagentProgress = { step: 6, currentTool: 'Bash', filesWritten: 3, startedAt: NOW - 245_000 }

function translator(lng: string): I18n {
  const instance = createInstance()
  void instance.use(initReactI18next).init({
    lng,
    initAsync: false,
    keySeparator: false,
    nsSeparator: false,
    interpolation: { escapeValue: false },
    resources: { en: { translation: en }, pl: { translation: pl }, 'zh-Hans': { translation: zhHans } },
  })
  return instance
}

function subagentMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'tool-1', role: 'tool', content: '', timestamp: NOW - 246_000, toolName: 'subagent', toolUseId: 'call-1',
    toolInput: { task: 'Write chapters' }, toolStatus: 'executing', subagentProgress: progress, ...overrides,
  }
}

function renderCard(message: Message): string {
  const turn = groupMessagesByTurn([message]).find(item => item.type === 'assistant') as AssistantTurn
  return renderToStaticMarkup(
    <I18nextProvider i18n={translator('zh-Hans')}>
      <TurnCard turnId="turn-1" activities={turn.activities} isStreaming isComplete={false} defaultExpanded />
    </I18nextProvider>,
  )
}

describe('subagent progress', () => {
  beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(NOW) })
  afterEach(() => { jest.useRealTimers() })

  it('shows step, tool, written files, and elapsed time on the running tool card', () => {
    const text = renderCard(subagentMessage()).replace(/<[^>]*>/g, '')
    expect(text).toContain('Write chapters')
    expect(text).toContain('第 6 步 · Bash · 已写 3 个文件 · 4:05')
  })

  it('hides progress once the tool ends', () => {
    for (const toolStatus of ['completed', 'error'] as const) {
      const html = renderCard(subagentMessage({ toolStatus, toolResult: 'done', isError: toolStatus === 'error' }))
      expect(html).not.toContain('data-testid="subagent-progress"')
    }
  })

  it('names only what is known and follows the plural rules of the language', () => {
    expect(describeSubagentProgress(translator('en').t, { step: 1, filesWritten: 0 })).toBe('Step 1')
    expect(describeSubagentProgress(translator('pl').t, progress)).toBe('Krok 6 · Bash · Zapisano 3 pliki')
  })

  it('formats elapsed time without translated units', () => {
    expect([5, 60, 245, 2700].map(formatElapsed)).toEqual(['5s', '1:00', '4:05', '45:00'])
  })
})
