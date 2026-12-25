// input: Tool activity payloads from backend adapters.
// output: Regression coverage for renderer file-change extraction.
// pos: Unit tests for chat diff overlay change normalization.

import { describe, expect, it } from 'bun:test'
import type { ActivityItem } from '@craft-agent/ui'
import type { Message } from '@craft-agent/core'
import { groupMessagesByTurn } from '@craft-agent/ui/chat/turn-utils'
import { collectFileChangesFromActivities, getFirstFileChangeIdForActivity } from '../file-changes'

function activity(overrides: Partial<ActivityItem>): ActivityItem {
  return {
    id: overrides.id ?? 'activity-1',
    type: overrides.type ?? 'tool',
    toolName: overrides.toolName ?? 'Edit',
    toolInput: overrides.toolInput ?? {},
    status: overrides.status ?? 'completed',
    timestamp: overrides.timestamp ?? Date.now(),
    error: overrides.error,
  }
}

describe('collectFileChangesFromActivities', () => {
  it('expands Pi edits[] into one FileChange per replacement', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'edit-1',
        toolName: 'Edit',
        toolInput: {
          file_path: '/src/app.ts',
          edits: [
            { oldText: 'const a = 1', newText: 'const a = 2' },
            { oldText: 'const b = 1', newText: 'const b = 2' },
          ],
        },
      }),
    ])

    expect(changes).toHaveLength(2)
    expect(changes.map((change) => change.id)).toEqual(['edit-1:0', 'edit-1:1'])
    expect(changes.map((change) => change.filePath)).toEqual(['/src/app.ts', '/src/app.ts'])
    expect(changes.map((change) => change.changeKind)).toEqual(['modify', 'modify'])
    expect(changes.map((change) => change.original)).toEqual(['const a = 1', 'const b = 1'])
    expect(changes.map((change) => change.modified)).toEqual(['const a = 2', 'const b = 2'])
  })

  it('keeps single-edit activities on the original activity id', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'edit-2',
        toolName: 'Edit',
        toolInput: {
          path: '/src/app.ts',
          edits: [
            { oldText: 'const a = 1', newText: 'const a = 2' },
          ],
        },
      }),
    ])

    expect(changes).toHaveLength(1)
    expect(changes[0]?.id).toBe('edit-2')
  })

  it('finds the first expanded change id for a multi-edit activity', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'edit-3',
        toolName: 'Edit',
        toolInput: {
          file_path: '/src/app.ts',
          edits: [
            { oldText: 'alpha', newText: 'beta' },
            { oldText: 'gamma', newText: 'delta' },
          ],
        },
      }),
    ])

    expect(getFirstFileChangeIdForActivity('edit-3', changes)).toBe('edit-3:0')
  })

  it('finds the first per-file change id for Codex-style edit activities', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'edit-4',
        toolName: 'Edit',
        toolInput: {
          changes: [
            { path: '/src/a.ts', diff: '@@ -1 +1 @@' },
            { path: '/src/b.ts', diff: '@@ -1 +1 @@' },
          ],
        },
      }),
    ])

    expect(getFirstFileChangeIdForActivity('edit-4', changes)).toBe('edit-4-/src/a.ts')
  })

  it('uses the created file path from a new-file unified diff instead of /dev/null', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'edit-new-file',
        toolName: 'Edit',
        toolInput: {
          changes: [
            {
              path: '/dev/null',
              diff: [
                'diff --git a/dev/null b/src/new.ts',
                'new file mode 100644',
                'index 0000000..1111111',
                '--- /dev/null',
                '+++ b/src/new.ts',
                '@@ -0,0 +1 @@',
                '+export const value = 1',
              ].join('\n'),
            },
          ],
        },
      }),
    ])

    expect(changes[0]?.filePath).toBe('src/new.ts')
    expect(changes[0]?.id).toBe('edit-new-file-src/new.ts')
  })

  it('resolves relative unified diff paths against the session working directory', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'edit-new-file',
        toolName: 'Edit',
        toolInput: {
          changes: [
            {
              path: '/dev/null',
              diff: [
                'diff --git a/dev/null b/src/new.ts',
                'new file mode 100644',
                '--- /dev/null',
                '+++ b/src/new.ts',
                '@@ -0,0 +1 @@',
                '+export const value = 1',
              ].join('\n'),
            },
          ],
        },
      }),
    ], { basePath: '/Users/me/project' })

    expect(changes[0]?.filePath).toBe('/Users/me/project/src/new.ts')
  })

  it('does not prefix the base path when a patch path is the same absolute path without its leading slash', () => {
    const basePath = '/Users/dingzhijian/.craft-agent/workspaces/workspace-f5a8fu'
    const filePath = `${basePath}/正文/01.md`
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'edit-absolute-new-file',
        toolName: 'Edit',
        toolInput: {
          changes: [
            {
              path: '/dev/null',
              diff: [
                `diff --git a/dev/null b${filePath}`,
                'new file mode 100644',
                '--- /dev/null',
                `+++ b${filePath}`,
                '@@ -0,0 +1 @@',
                '+chapter',
              ].join('\n'),
            },
          ],
        },
      }),
    ], { basePath })

    expect(changes[0]?.filePath).toBe(filePath)
  })

  it('captures previous content for write changes when the tool payload includes it', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'write-previous-content',
        toolName: 'Write',
        toolInput: {
          file_path: '/novel/chapter.md',
          previous_content: '# Old chapter',
          content: '# New chapter',
        },
      }),
    ])

    expect(changes).toHaveLength(1)
    expect(changes[0]?.toolType).toBe('Write')
    expect(changes[0]?.changeKind).toBe('replace')
    expect(changes[0]?.original).toBe('# Old chapter')
    expect(changes[0]?.modified).toBe('# New chapter')
  })

  it('treats write payloads whose original mirrors content as new-file writes', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'write-new-file',
        toolName: 'Write',
        toolInput: {
          file_path: '/novel/正文/03.md',
          original: '# 第三章',
          content: '# 第三章',
        },
      }),
    ])

    expect(changes).toHaveLength(1)
    expect(changes[0]?.toolType).toBe('Write')
    expect(changes[0]?.changeKind).toBe('create')
    expect(changes[0]?.original).toBe('')
    expect(changes[0]?.modified).toBe('# 第三章')
  })

  it('treats captured write metadata that mirrors content as a new-file write', () => {
    const changes = collectFileChangesFromActivities([
      activity({
        id: 'write-new-file-captured',
        toolName: 'Write',
        toolInput: {
          file_path: '/novel/正文/04.md',
          previous_content: '# 第四章',
          content: '# 第四章',
        },
      }),
    ])

    expect(changes).toHaveLength(1)
    expect(changes[0]?.toolType).toBe('Write')
    expect(changes[0]?.original).toBe('')
    expect(changes[0]?.modified).toBe('# 第四章')
  })

  it('keeps failed empty Edit and Write activities out of successful file changes', () => {
    const messages: Message[] = [
      { id: 'user-1', role: 'user', content: 'Edit these files', timestamp: 1 },
      {
        id: 'failed-edit',
        role: 'tool',
        content: 'Running Edit...',
        toolName: 'Edit',
        toolInput: { file_path: '/novel/chapter.md', edits: [{ oldText: 'old', newText: 'new' }] },
        toolResult: '',
        isError: true,
        toolStatus: 'completed',
        timestamp: 2,
      },
      {
        id: 'failed-write',
        role: 'tool',
        content: 'Running Write...',
        toolName: 'Write',
        toolInput: { file_path: '/novel/appendix.md', content: 'new content' },
        toolResult: '',
        isError: true,
        toolStatus: 'completed',
        timestamp: 3,
      },
    ]
    const turn = groupMessagesByTurn(messages).find(candidate => candidate.type === 'assistant')
    if (!turn || turn.type !== 'assistant') throw new Error('assistant turn not found')
    const changes = collectFileChangesFromActivities(turn.activities)

    expect(changes).toHaveLength(2)
    expect(changes.every((change) => change.error)).toBe(true)
    expect(changes.filter((change) => !change.error)).toHaveLength(0)
  })
})
