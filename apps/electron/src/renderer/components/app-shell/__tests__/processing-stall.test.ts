import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  PROCESSING_STALL_THRESHOLD_MS,
  advanceProcessingProgressTracker,
  getInitialProcessingProgressTimestamp,
  getProcessingProgressSignature,
  getRemainingProcessingStallMs,
  isProcessingStalled,
} from '../processing-stall'
import type { Message, Session } from '../../../../shared/types'

// Linux CI runners lack a SUID chrome-sandbox; this test covers renderer boundaries, not the OS sandbox.
const LINUX_CI_SANDBOX_ARGS = process.platform === 'linux' ? ['--no-sandbox'] : []

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    workspaceId: 'ws-1',
    workspaceName: 'Test',
    messages: [],
    isProcessing: true,
    lastMessageAt: 100_000,
    ...overrides,
  }
}

describe('processing-stall detection', () => {
  it('returns null progress signature when not processing', () => {
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hi', timestamp: 100 }]
    expect(getProcessingProgressSignature(makeSession({ isProcessing: false }), messages)).toBeNull()
  })

  it('changes signature on streaming text, tool activity, task progress, status, and token updates', () => {
    const baseMessages: Message[] = [
      { id: 'u1', role: 'user', content: 'hello', timestamp: 1000 },
      { id: 'a1', role: 'assistant', content: 'Hel', isStreaming: true, timestamp: 1100 },
    ]
    const session = makeSession()

    const sig1 = getProcessingProgressSignature(session, baseMessages)
    const sigDelta = getProcessingProgressSignature(session, [
      baseMessages[0]!,
      { ...baseMessages[1]!, content: 'Hello world' },
    ])
    expect(sigDelta).not.toBe(sig1)

    const sigToolStart = getProcessingProgressSignature(session, [
      ...baseMessages,
      { id: 't1', role: 'tool', content: '', toolName: 'Bash', toolUseId: 'tu-1', toolStatus: 'executing', timestamp: 1200 },
    ])
    expect(sigToolStart).not.toBe(sigDelta)

    const sigTaskProgress = getProcessingProgressSignature(session, [
      ...baseMessages,
      { id: 't1', role: 'tool', content: '', toolName: 'Task', toolUseId: 'tu-1', toolStatus: 'backgrounded', elapsedSeconds: 5, timestamp: 1200 },
    ])
    const sigTaskProgressNext = getProcessingProgressSignature(session, [
      ...baseMessages,
      { id: 't1', role: 'tool', content: '', toolName: 'Task', toolUseId: 'tu-1', toolStatus: 'backgrounded', elapsedSeconds: 10, timestamp: 1200 },
    ])
    expect(sigTaskProgressNext).not.toBe(sigTaskProgress)

    const subagentSignatures = [
      { step: 1, filesWritten: 0, startedAt: 1200 },
      { step: 1, filesWritten: 0, startedAt: 1200, currentTool: 'Write' },
      { step: 1, filesWritten: 1, startedAt: 1200, currentTool: 'Write' },
      { step: 2, filesWritten: 1, startedAt: 1200, currentTool: 'Write' },
    ].map(subagentProgress => getProcessingProgressSignature(session, [
      ...baseMessages,
      { id: 't1', role: 'tool', content: '', toolName: 'subagent', toolUseId: 'tu-1', toolStatus: 'executing', subagentProgress, timestamp: 1200 },
    ]))
    expect(new Set(subagentSignatures).size).toBe(4)

    const sigStatus = getProcessingProgressSignature(
      makeSession({ currentStatus: { message: 'Retrying...', statusType: 'retrying' } }),
      baseMessages,
    )
    expect(sigStatus).not.toBe(sig1)

    const sigTokens = getProcessingProgressSignature(
      makeSession({ tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 1200, costUsd: 0 } }),
      baseMessages,
    )
    expect(sigTokens).not.toBe(sig1)
  })

  it('changes signature on same-length content, toolResult, and toolInput updates', () => {
    const session = makeSession()
    const baseUser: Message = { id: 'u1', role: 'user', content: 'hello', timestamp: 1000 }

    const sigContentA = getProcessingProgressSignature(session, [
      baseUser,
      { id: 'a1', role: 'assistant', content: 'Step 1/5', isStreaming: true, timestamp: 1100 },
    ])
    const sigContentB = getProcessingProgressSignature(session, [
      baseUser,
      { id: 'a1', role: 'assistant', content: 'Step 2/5', isStreaming: true, timestamp: 1100 },
    ])
    expect(sigContentB).not.toBe(sigContentA)

    const sigResultA = getProcessingProgressSignature(session, [
      baseUser,
      { id: 't1', role: 'tool', content: '', toolName: 'Bash', toolUseId: 'tu-1', toolStatus: 'completed', toolResult: 'ok', timestamp: 1200 },
    ])
    const sigResultB = getProcessingProgressSignature(session, [
      baseUser,
      { id: 't1', role: 'tool', content: '', toolName: 'Bash', toolUseId: 'tu-1', toolStatus: 'completed', toolResult: 'no', timestamp: 1200 },
    ])
    expect(sigResultB).not.toBe(sigResultA)

    const sigEmptyInput = getProcessingProgressSignature(session, [
      baseUser,
      { id: 't1', role: 'tool', content: '', toolName: 'Bash', toolUseId: 'tu-1', toolStatus: 'executing', toolInput: {}, timestamp: 1200 },
    ])
    const sigFullInput = getProcessingProgressSignature(session, [
      baseUser,
      { id: 't1', role: 'tool', content: '', toolName: 'Bash', toolUseId: 'tu-1', toolStatus: 'executing', toolInput: { command: 'ls' }, timestamp: 1200 },
    ])
    expect(sigFullInput).not.toBe(sigEmptyInput)
  })

  it('derives initial progress timestamp from latest turn activity and clamps future clocks', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'hello', timestamp: 10_000 },
      { id: 't1', role: 'tool', content: '', toolStatus: 'completed', timestamp: 25_000 },
    ]
    expect(getInitialProcessingProgressTimestamp(makeSession({ lastMessageAt: 15_000 }), messages, 90_000)).toBe(25_000)
    expect(getInitialProcessingProgressTimestamp(makeSession({ lastMessageAt: 120_000 }), messages, 90_000)).toBe(90_000)
    expect(getInitialProcessingProgressTimestamp(makeSession({ lastMessageAt: 0 }), [], 90_000)).toBe(90_000)
  })

  it('triggers stall only after PROCESSING_STALL_THRESHOLD_MS without progress and resets on new progress', () => {
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: 100_000 }]
    const session = makeSession({ lastMessageAt: 100_000 })

    const t0 = 100_000
    const tracker1 = advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      wasIdleOnSameSession: true,
      now: t0,
    })
    expect(isProcessingStalled(tracker1, t0 + PROCESSING_STALL_THRESHOLD_MS - 1)).toBe(false)
    expect(isProcessingStalled(tracker1, t0 + PROCESSING_STALL_THRESHOLD_MS)).toBe(true)

    const tProgress = t0 + PROCESSING_STALL_THRESHOLD_MS + 5_000
    const tracker2 = advanceProcessingProgressTracker(tracker1, {
      session,
      transcriptMessages: [
        ...messages,
        { id: 'a1', role: 'assistant', content: 'Working', isStreaming: true, timestamp: tProgress },
      ],
      now: tProgress,
    })
    expect(isProcessingStalled(tracker2, tProgress)).toBe(false)
    expect(isProcessingStalled(tracker2, tProgress + PROCESSING_STALL_THRESHOLD_MS - 1)).toBe(false)
    expect(isProcessingStalled(tracker2, tProgress + PROCESSING_STALL_THRESHOLD_MS)).toBe(true)
  })

  it('flags an already-stuck session immediately after switching to it', () => {
    const now = 200_000
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: 120_000 }]
    const tracker = advanceProcessingProgressTracker(null, {
      session: makeSession({ id: 'session-2', lastMessageAt: 120_000 }),
      transcriptMessages: messages,
      now,
    })
    expect(isProcessingStalled(tracker, now)).toBe(true)
  })

  it('pauses stall tracking during structured prompts or message loading and resets on resume', () => {
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: 100_000 }]
    const session = makeSession({ lastMessageAt: 100_000 })

    expect(advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      messagesLoading: true,
      now: 200_000,
    })).toBeNull()

    expect(advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      hasStructuredPrompt: true,
      now: 200_000,
    })).toBeNull()

    const resumed = advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      wasStructuredPromptOpen: true,
      now: 200_000,
    })
    expect(resumed?.lastProgressAt).toBe(200_000)
    expect(isProcessingStalled(resumed, 200_000)).toBe(false)
    expect(getRemainingProcessingStallMs(resumed, 200_000)).toBe(PROCESSING_STALL_THRESHOLD_MS)
  })

  it('restarts a full 60s window after a structured prompt closes on an already-stalled turn', () => {
    const t0 = 100_000
    const messages: Message[] = [{ id: 'u1', role: 'user', content: 'hello', timestamp: t0 }]
    const session = makeSession({ lastMessageAt: t0 })

    const initial = advanceProcessingProgressTracker(null, {
      session,
      transcriptMessages: messages,
      wasIdleOnSameSession: true,
      now: t0,
    })
    expect(isProcessingStalled(initial, t0 + PROCESSING_STALL_THRESHOLD_MS)).toBe(true)

    const paused = advanceProcessingProgressTracker(initial, {
      session,
      transcriptMessages: messages,
      hasStructuredPrompt: true,
      now: t0 + PROCESSING_STALL_THRESHOLD_MS + 5_000,
    })
    expect(paused).toBeNull()
    expect(isProcessingStalled(paused, t0 + PROCESSING_STALL_THRESHOLD_MS + 5_000)).toBe(false)

    const tClose = t0 + PROCESSING_STALL_THRESHOLD_MS + 10_000
    const resumed = advanceProcessingProgressTracker(paused, {
      session,
      transcriptMessages: messages,
      wasStructuredPromptOpen: true,
      now: tClose,
    })
    expect(isProcessingStalled(resumed, tClose)).toBe(false)
    expect(isProcessingStalled(resumed, tClose + PROCESSING_STALL_THRESHOLD_MS - 1)).toBe(false)
    expect(isProcessingStalled(resumed, tClose + PROCESSING_STALL_THRESHOLD_MS)).toBe(true)

    // Even if a caller passes a prior non-null tracker directly, closing a prompt still resets the window.
    const tDirectClose = tClose + PROCESSING_STALL_THRESHOLD_MS + 5_000
    const directResumed = advanceProcessingProgressTracker(resumed, {
      session,
      transcriptMessages: messages,
      wasStructuredPromptOpen: true,
      now: tDirectClose,
    })
    expect(directResumed?.lastProgressAt).toBe(tDirectClose)
    expect(isProcessingStalled(directResumed, tDirectClose)).toBe(false)
  })

  it('wires the pure stall state machine directly into ChatDisplay without a duplicate inline tracker', () => {
    const chatDisplaySource = readFileSync(new URL('../ChatDisplay.tsx', import.meta.url), 'utf-8')
    expect(chatDisplaySource).toContain('advanceProcessingProgressTracker')
    expect(chatDisplaySource).toContain('isProcessingStalled')
    expect(chatDisplaySource).toContain("t('chat.processing.stalled')")
    expect(chatDisplaySource).toContain('hasStructuredPrompt: Boolean(structuredInput)')
    expect(chatDisplaySource).not.toContain('stallTrackerRef')
    expect(chatDisplaySource).not.toContain('stalledKey')
  })

  it('clears stall warning across structured prompts and resets on same-length content updates in real ChatDisplay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chat-stall-ui-'))
    try {
      const bundlePath = join(dir, 'bundle.js')
      const appShellTestDir = import.meta.dir
      const tsconfig = resolve(appShellTestDir, '../../../../../tsconfig.json')
      const entryCode = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { Provider as JotaiProvider } from 'jotai'
import { MotionConfig } from 'motion/react'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { TooltipProvider } from '@craft-agent/ui'
import { FocusProvider } from '@/context/FocusContext'
import { EscapeInterruptProvider } from '@/context/EscapeInterruptContext'
import { AppShellProvider } from '@/context/AppShellContext'
import { ChatDisplay } from '../ChatDisplay'

try {
  void window.localStorage
} catch {
  const store = new Map()
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(String(k), String(v)) },
      removeItem: (k) => { store.delete(k) },
      clear: () => { store.clear() },
      key: (i) => Array.from(store.keys())[i] ?? null,
      get length() { return store.size },
    },
  })
}

const realSetTimeout = window.setTimeout.bind(window)
const realClearTimeout = window.clearTimeout.bind(window)
let nowMs = 1_000_000
let nextTimerId = 1_000_000
const longTimers = new Map()

Date.now = () => nowMs
window.setTimeout = (fn, ms = 0, ...args) => {
  if (typeof ms === 'number' && ms >= 5_000) {
    const id = nextTimerId++
    longTimers.set(id, { fn, runAt: nowMs + ms, args })
    return id
  }
  return realSetTimeout(fn, ms, ...args)
}
window.clearTimeout = (id) => {
  if (longTimers.has(id)) {
    longTimers.delete(id)
    return
  }
  realClearTimeout(id)
}
window.__now = () => nowMs
window.__advanceTime = async (deltaMs) => {
  const target = nowMs + deltaMs
  while (true) {
    let earliestId = null
    let earliestAt = Infinity
    for (const [id, entry] of longTimers.entries()) {
      if (entry.runAt <= target && entry.runAt < earliestAt) {
        earliestAt = entry.runAt
        earliestId = id
      }
    }
    if (earliestId === null) break
    const entry = longTimers.get(earliestId)
    longTimers.delete(earliestId)
    nowMs = Math.max(nowMs, entry.runAt)
    entry.fn(...entry.args)
    await new Promise(r => realSetTimeout(r, 20))
  }
  nowMs = target
  await new Promise(r => realSetTimeout(r, 20))
}
window.__pause = (ms = 50) => new Promise(r => realSetTimeout(r, ms))

window.electronAPI = new Proxy({
  readPreferences: async () => ({ content: '{}' }),
  writePreferences: async () => ({}),
  getSendMessageKey: async () => 'enter',
  getAutoCapitalisation: async () => false,
  getSpellCheck: async () => false,
  onSessionEvent: () => () => {},
  browserPane: {
    list: async () => [],
    onStateChanged: () => () => {},
    onRemoved: () => () => {},
    focus: async () => {},
  },
}, {
  get(target, prop) {
    if (prop in target) return target[prop]
    return async () => undefined
  },
})

function Harness() {
  const [session, setSession] = React.useState({
    id: 'session-1',
    workspaceId: 'ws-1',
    workspaceName: 'Test',
    isProcessing: true,
    lastMessageAt: 1_000_000,
    messages: [
      { id: 'u1', role: 'user', content: 'hello', timestamp: 1_000_000 },
    ],
  })
  const [pendingPermission, setPendingPermission] = React.useState(undefined)
  const [pendingUserQuestion, setPendingUserQuestion] = React.useState(undefined)
  const [pendingCredential, setPendingCredential] = React.useState(undefined)

  React.useEffect(() => {
    window.__commitCount = (window.__commitCount || 0) + 1
  })

  window.__setState = {
    setSession,
    setPendingPermission,
    setPendingUserQuestion,
    setPendingCredential,
  }

  const mockAppShell = {
    sessions: [],
    workspaces: [{ id: 'ws-1', name: 'Test', slug: 'test', rootPath: '/tmp/ws', createdAt: 0 }],
    activeWorkspaceId: 'ws-1',
    activeSessionId: session?.id ?? null,
    currentModel: 'claude-sonnet-4-5',
    connectionDefaultModel: null,
    getDraft: () => '',
    onSelectSession: () => {},
    onSelectWorkspace: () => {},
    onOpenSettings: () => {},
    onOpenKeyboardShortcuts: () => {},
    onOpenStoredUserPreferences: () => {},
    onReset: () => {},
    onSessionOptionsChange: () => {},
    onInputChange: () => {},
    onOpenFile: () => {},
    onOpenUrl: () => {},
    onModelChange: () => {},
    onRefreshWorkspaces: () => {},
    onCreateSession: async () => session,
    onSendMessage: () => {},
    onRenameSession: () => {},
    onFlagSession: () => {},
    onUnflagSession: () => {},
    onMarkSessionRead: () => {},
    onMarkSessionUnread: () => {},
    onSetActiveViewingSession: () => {},
    onSessionStatusChange: () => {},
    onDeleteSession: async () => true,
    enabledSources: [],
    skills: [],
    mentionFiles: [],
    enabledModes: ['safe', 'ask', 'allow-all'],
  }

  return (
    <MotionConfig reducedMotion="user">
      <JotaiProvider>
        <AppShellProvider value={mockAppShell}>
          <FocusProvider>
            <EscapeInterruptProvider>
              <TooltipProvider>
                <ChatDisplay
                  session={session}
                  onSendMessage={() => {}}
                  onOpenFile={() => {}}
                  onOpenUrl={() => {}}
                  currentModel="claude-sonnet-4-5"
                  onModelChange={() => {}}
                  pendingPermission={pendingPermission}
                  onRespondToPermission={() => {}}
                  pendingUserQuestion={pendingUserQuestion}
                  onRespondToUserQuestion={() => {}}
                  pendingCredential={pendingCredential}
                  onRespondToCredential={() => {}}
                />
              </TooltipProvider>
            </EscapeInterruptProvider>
          </FocusProvider>
        </AppShellProvider>
      </JotaiProvider>
    </MotionConfig>
  )
}

i18n.init({ lng: 'en', resources: { en: { translation: en } } }).then(() => {
  createRoot(document.getElementById('root')).render(
    <I18nextProvider i18n={i18n}>
      <Harness />
    </I18nextProvider>
  )
  window.__mounted = true
})
`
      // Isolate esbuild in a one-shot Bun child process to avoid shared subprocess pipes under bun test.
      const buildScript = `
import { build } from 'esbuild'
await build({
  stdin: {
    contents: ${JSON.stringify(entryCode)},
    resolveDir: ${JSON.stringify(appShellTestDir)},
    loader: 'tsx',
  },
  bundle: true,
  write: true,
  outfile: ${JSON.stringify(bundlePath)},
  platform: 'browser',
  format: 'iife',
  tsconfig: ${JSON.stringify(tsconfig)},
  loader: {
    '.png': 'empty',
    '.svg': 'empty',
    '.css': 'empty',
    '.ttf': 'empty',
    '.woff': 'empty',
    '.woff2': 'empty',
  },
  plugins: [
    {
      name: 'stub-contexts-and-assets',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /\\?url$/ }, () => ({ path: 'stub-url', namespace: 'stub' }))
        pluginBuild.onResolve({ filter: /^@\\/context\\/ThemeContext$/ }, () => ({ path: 'stub-theme', namespace: 'stub' }))
        pluginBuild.onResolve({ filter: /^@\\/contexts\\/NavigationContext$/ }, () => ({ path: 'stub-nav', namespace: 'stub' }))
        pluginBuild.onLoad({ filter: /^stub-url$/, namespace: 'stub' }, () => ({
          contents: "export default ''",
          loader: 'js',
        }))
        pluginBuild.onLoad({ filter: /^stub-theme$/, namespace: 'stub' }, () => ({
          contents: "export function useTheme() { return { isDark: false, isScenic: false, theme: {}, defaultTheme: {}, shikiTheme: 'github-light', shikiConfig: {}, presetTheme: null } }",
          loader: 'js',
        }))
        pluginBuild.onLoad({ filter: /^stub-nav$/, namespace: 'stub' }, () => ({
          contents: "export function useNavigationActions() { return { navigate: () => {} } }",
          loader: 'js',
        }))
      },
    },
  ],
})
`
      const bundle = Bun.spawnSync([process.execPath, '-e', buildScript], {
        cwd: appShellTestDir,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
      })
      expect(bundle.exitCode, `esbuild ${bundle.signalCode ?? ''}\n${bundle.stderr.toString()}`).toBe(0)
      const bundleCode = readFileSync(bundlePath, 'utf-8')

      const checks = `async () => {
        const wait = async (test, label = 'condition') => {
          for (let i = 0; i < 200; i++) {
            if (test()) return;
            await window.__pause(25);
          }
          throw new Error('Timeout waiting for: ' + label);
        };
        const flushCommit = async (mutate) => {
          const before = window.__commitCount || 0;
          mutate();
          await wait(() => (window.__commitCount || 0) > before, 'react commit');
          // Let 0ms timers (e.g. already-stalled session detection) and effects settle.
          await window.__pause(30);
        };
        const getIndicator = () => document.querySelector('[data-testid="processing-indicator"]');
        const isStalledIndicator = () => {
          const el = getIndicator();
          return Boolean(el && el.getAttribute('role') === 'status');
        };
        const hasStalledText = () => {
          const el = getIndicator();
          return Boolean(el && el.textContent && el.textContent.includes('No new progress for a while'));
        };
        const waitForStall = async (expected) => {
          await wait(
            () => isStalledIndicator() === expected && hasStalledText() === expected,
            'stall=' + expected,
          );
          return expected;
        };

        await wait(
          () => window.__mounted && (window.__commitCount || 0) >= 1 && Boolean(getIndicator()) && document.body.textContent.includes('hello'),
          'initial mount',
        );
        await window.__pause(50);
        const initial = isStalledIndicator() || hasStalledText();

        // 1) Stall after 60s -> Permission prompt opens -> closes -> must wait another 60s
        await window.__advanceTime(60000);
        const after60s = await waitForStall(true);

        await flushCommit(() => {
          window.__setState.setPendingPermission({
            requestId: 'perm-1',
            sessionId: 'session-1',
            toolName: 'Bash',
            command: 'ls',
            description: 'Run ls',
          });
        });
        await wait(() => document.body.textContent.includes('Permission required'), 'permission prompt open');
        const whilePermissionOpen = await waitForStall(false);

        await flushCommit(() => {
          window.__setState.setPendingPermission(undefined);
        });
        await wait(() => !document.body.textContent.includes('Permission required'), 'permission prompt closed');
        await window.__pause(550);
        const immediatelyAfterPermissionClose = isStalledIndicator() || hasStalledText();

        await window.__advanceTime(59999);
        await window.__pause(550);
        const beforeFull60sAfterPermissionClose = isStalledIndicator() || hasStalledText();

        await window.__advanceTime(1);
        const afterFull60sAfterPermissionClose = await waitForStall(true);

        // 2) Question prompt & Credential prompt also clear stalled state on close
        await flushCommit(() => {
          window.__setState.setPendingUserQuestion({
            requestId: 'q-1',
            sessionId: 'session-1',
            questions: [{ header: 'Pick', question: 'Which option?', options: [{ label: 'A', description: 'Option A' }], multiSelect: false }],
          });
        });
        await wait(() => document.body.textContent.includes('Which option?'), 'question prompt open');
        const whileQuestionOpen = await waitForStall(false);

        await flushCommit(() => {
          window.__setState.setPendingUserQuestion(undefined);
        });
        await wait(() => !document.body.textContent.includes('Which option?'), 'question prompt closed');
        await window.__pause(550);
        const immediatelyAfterQuestionClose = isStalledIndicator() || hasStalledText();

        await window.__advanceTime(60000);
        const afterQuestionStalledAgain = await waitForStall(true);

        await flushCommit(() => {
          window.__setState.setPendingCredential({
            requestId: 'cred-1',
            sessionId: 'session-1',
            sourceSlug: 'github',
            sourceName: 'GitHub',
            type: 'credential',
            mode: 'bearer',
          });
        });
        await wait(() => document.body.textContent.includes('GitHub'), 'credential prompt open');
        const whileCredentialOpen = await waitForStall(false);

        await flushCommit(() => {
          window.__setState.setPendingCredential(undefined);
        });
        await wait(() => !document.body.textContent.includes('GitHub'), 'credential prompt closed');
        await window.__pause(550);
        const immediatelyAfterCredentialClose = isStalledIndicator() || hasStalledText();

        // 3) Same-length content replacement refreshes the 60s timer in ChatDisplay
        const tProgress1 = window.__now();
        await flushCommit(() => {
          window.__setState.setSession({
            id: 'session-1',
            workspaceId: 'ws-1',
            workspaceName: 'Test',
            isProcessing: true,
            lastMessageAt: 1_000_000,
            messages: [
              { id: 'u1', role: 'user', content: 'hello', timestamp: 1_000_000 },
              { id: 'a1', role: 'assistant', content: 'Step 1/5', isStreaming: true, timestamp: tProgress1 },
            ],
          });
        });
        await window.__advanceTime(50000);
        const tProgress2 = window.__now();
        await flushCommit(() => {
          window.__setState.setSession({
            id: 'session-1',
            workspaceId: 'ws-1',
            workspaceName: 'Test',
            isProcessing: true,
            lastMessageAt: 1_000_000,
            messages: [
              { id: 'u1', role: 'user', content: 'hello', timestamp: 1_000_000 },
              { id: 'a1', role: 'assistant', content: 'Step 2/5', isStreaming: true, timestamp: tProgress2 },
            ],
          });
        });
        await window.__advanceTime(20000);
        await window.__pause(550);
        const afterSameLengthUpdate20s = isStalledIndicator() || hasStalledText();
        await window.__advanceTime(40000);
        const afterSameLengthUpdate60s = await waitForStall(true);

        // 4) Switching from stalled session to fresh session clears stall immediately; switching to stuck session flags it
        const tSwitch = window.__now();
        await flushCommit(() => {
          window.__setState.setSession({
            id: 'session-2',
            workspaceId: 'ws-1',
            workspaceName: 'Test',
            isProcessing: true,
            lastMessageAt: tSwitch,
            messages: [
              { id: 'u2', role: 'user', content: 'fresh session', timestamp: tSwitch },
            ],
          });
        });
        await window.__pause(550);
        const freshSwitchedStalled = isStalledIndicator() || hasStalledText();

        await flushCommit(() => {
          window.__setState.setSession({
            id: 'session-3',
            workspaceId: 'ws-1',
            workspaceName: 'Test',
            isProcessing: true,
            lastMessageAt: tSwitch - 65000,
            messages: [
              { id: 'u3', role: 'user', content: 'stuck session', timestamp: tSwitch - 65000 },
            ],
          });
        });
        const stuckSwitchedStalled = await waitForStall(true);

        // 5) Starting processing from idle on the same session starts a fresh 60s window even with an older lastMessageAt
        const tIdle = window.__now();
        await flushCommit(() => {
          window.__setState.setSession({
            id: 'session-4',
            workspaceId: 'ws-1',
            workspaceName: 'Test',
            isProcessing: false,
            lastMessageAt: tIdle - 120000,
            messages: [
              { id: 'u4', role: 'user', content: 'earlier message', timestamp: tIdle - 120000 },
            ],
          });
        });
        await flushCommit(() => {
          window.__setState.setSession({
            id: 'session-4',
            workspaceId: 'ws-1',
            workspaceName: 'Test',
            isProcessing: true,
            lastMessageAt: tIdle - 120000,
            messages: [
              { id: 'u4', role: 'user', content: 'earlier message', timestamp: tIdle - 120000 },
            ],
          });
        });
        await window.__pause(550);
        const sameSessionStartStalled = isStalledIndicator() || hasStalledText();
        await window.__advanceTime(59999);
        await window.__pause(550);
        const sameSessionBefore60s = isStalledIndicator() || hasStalledText();
        await window.__advanceTime(1);
        const sameSessionAt60s = await waitForStall(true);

        return {
          initial,
          after60s,
          whilePermissionOpen,
          immediatelyAfterPermissionClose,
          beforeFull60sAfterPermissionClose,
          afterFull60sAfterPermissionClose,
          whileQuestionOpen,
          immediatelyAfterQuestionClose,
          afterQuestionStalledAgain,
          whileCredentialOpen,
          immediatelyAfterCredentialClose,
          afterSameLengthUpdate20s,
          afterSameLengthUpdate60s,
          freshSwitchedStalled,
          stuckSwitchedStalled,
          sameSessionStartStalled,
          sameSessionBefore60s,
          sameSessionAt60s,
        };
      }`

      const script = join(dir, 'run.cjs')
      await writeFile(script, `
const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await win.loadURL('data:text/html,' + encodeURIComponent('<!DOCTYPE html><html><body><div id="root"></div></body></html>'));
  await win.webContents.executeJavaScript(${JSON.stringify(bundleCode)});
  const out = await win.webContents.executeJavaScript(${JSON.stringify(`(${checks})()`)});
  console.log('RESULT:' + JSON.stringify(out));
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
      `)

      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      // Other suites mock electron globally; resolve its binary in a fresh Bun process.
      const binary = Bun.spawnSync([process.execPath, '-e', "process.stdout.write(require('electron'))"])
      expect(binary.exitCode, binary.stderr.toString()).toBe(0)
      const child = Bun.spawn([binary.stdout.toString(), ...LINUX_CI_SANDBOX_ARGS, script], {
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const timer = setTimeout(() => child.kill(), 45_000)
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      clearTimeout(timer)
      expect(exit, stderr).toBe(0)
      const result = JSON.parse(stdout.split('RESULT:')[1]!.trim())
      expect(result).toEqual({
        initial: false,
        after60s: true,
        whilePermissionOpen: false,
        immediatelyAfterPermissionClose: false,
        beforeFull60sAfterPermissionClose: false,
        afterFull60sAfterPermissionClose: true,
        whileQuestionOpen: false,
        immediatelyAfterQuestionClose: false,
        afterQuestionStalledAgain: true,
        whileCredentialOpen: false,
        immediatelyAfterCredentialClose: false,
        afterSameLengthUpdate20s: false,
        afterSameLengthUpdate60s: true,
        freshSwitchedStalled: false,
        stuckSwitchedStalled: true,
        sameSessionStartStalled: false,
        sameSessionBefore60s: false,
        sameSessionAt60s: true,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 50_000)
})
