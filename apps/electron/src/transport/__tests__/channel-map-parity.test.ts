// input: Renderer ElectronAPI methods and the runtime transport channel map
// output: Compile-time and runtime parity checks for routed and direct IPC methods
// pos: Guards preload transport wiring from drifting out of the renderer contract

import { describe, it, expect } from 'bun:test'
import type { ElectronAPI } from '../../shared/types'
import { CHANNEL_MAP } from '../channel-map'

type AnyFn = (...args: any[]) => any

type FunctionKeys<T> = {
  [K in keyof T]-?: Extract<T[K], AnyFn> extends never ? never : K
}[keyof T] & string

type BrowserPaneKeys = `browserPane.${FunctionKeys<ElectronAPI['browserPane']>}`

// Methods excluded from CHANNEL_MAP because they are implemented directly in the preload
// (no IPC round-trip to the main process). Each reads local state or orchestrates client-side.
type ApiToChannelMapKeys = Exclude<
  FunctionKeys<ElectronAPI>,
  | 'performOAuth'
  | 'getTransportConnectionState'
  | 'getRuntimeEnvironment'
  | 'notifyShellInteractive' // direct IPC signal — starts deferred desktop runtime after first product paint
  | 'onTransportConnectionStateChanged'
  | 'reconnectTransport'
  | 'isChannelAvailable'
  | 'getSystemWarnings' // reads env var set at startup — no IPC needed
  | 'relaunchApp' // direct IPC to main process — not through WS RPC
  | 'setWorkspaceArchived' // direct IPC to main process — updates local project catalog metadata
  | 'removeWorkspace' // direct IPC to main process — modifies local config
  | 'invokeOnServer' // direct IPC to main process — cross-server RPC
  | 'getClientAuthState' // direct IPC to main process — client startup auth state
  | 'signInClient' // direct IPC to main process — Neon Auth email/password login
  | 'signUpClient' // direct IPC to main process — Neon Auth email/password registration
  | 'verifyClientEmail' // direct IPC to main process — Neon Auth email OTP verification
  | 'resendClientVerificationEmail' // direct IPC to main process — Neon Auth email OTP resend
  | 'signInWithFeishuClient' // direct IPC to main process — Feishu OAuth login
  | 'submitFeedbackIssue' // direct IPC to main process — feedback endpoint/GitHub token stay out of renderer
  | 'previewDiagnosticBundle' // direct IPC to main process — reads this machine's logs and transcript
  | 'exportDiagnosticBundle' // direct IPC to main process — native save dialog and local ZIP
  | 'revealDiagnosticBundle' // direct IPC to main process — reveals only a bundle it just saved
  | 'listMcpServersFromMarket' // direct IPC to main process — fixed-origin read-only registry request
  | 'listSkillsFromMarket' // direct IPC to main process — authenticated company catalog reads
  | 'getSkillDetailFromMarket' // direct IPC to main process — authenticated Skill detail reads
  | 'downloadSkillFromMarket' // direct IPC to main process — authenticated bundle download and verification
  | 'publishSkillToMarket' // direct IPC to main process — ephemeral Market token stays out of renderer
  | 'cancelFeishuSignInClient' // direct IPC to main process — cancels pending Feishu OAuth login
  | 'signOutClient' // direct IPC to main process — clears process-local auth state
  | 'requestClientWallet' // direct IPC to main process — wallet authorization stays with desktop client auth
  | 'onClientAuthStateChanged' // direct IPC listener — cross-window client auth state sync
  | 'getChatGptPlanStatus' // desktop-only IPC; no WebSocket credential or status surface
  | 'connectChatGptPlan'
  | 'cancelChatGptPlan'
  | 'disconnectChatGptPlan'
  | 'transferSessionToWorkspace' // direct IPC to main process — orchestrated remote transfer
  | 'changeLanguage' // direct IPC to main process — syncs i18n language
  | 'getFilePath' // renderer-local — webUtils.getPathForFile, no IPC round-trip
  | 'reportRendererCrash' // direct IPC to main process — crash diagnostic must reach main.log
> | BrowserPaneKeys
type ChannelMapKeys = keyof typeof CHANNEL_MAP & string

type AssertNever<T extends never> = true

// Compile-time guardrails: if these fail, CHANNEL_MAP and ElectronAPI drifted.
const _missingFromMap: AssertNever<Exclude<ApiToChannelMapKeys, ChannelMapKeys>> = true
const _extraInMap: AssertNever<Exclude<ChannelMapKeys, ApiToChannelMapKeys>> = true

void _missingFromMap
void _extraInMap

describe('CHANNEL_MAP runtime contract', () => {
  it('has valid entry kinds and channels', () => {
    for (const [method, entry] of Object.entries(CHANNEL_MAP)) {
      expect(typeof method).toBe('string')
      expect(entry.type === 'invoke' || entry.type === 'listener').toBe(true)
      expect(typeof entry.channel).toBe('string')
      expect(entry.channel.length).toBeGreaterThan(0)

      if (entry.type === 'listener') {
        expect((entry as any).transform).toBeUndefined()
      }
    }
  })

  it('contains at least one listener and one invoke entry', () => {
    const values = Object.values(CHANNEL_MAP)
    expect(values.some((entry) => entry.type === 'listener')).toBe(true)
    expect(values.some((entry) => entry.type === 'invoke')).toBe(true)
  })
})
