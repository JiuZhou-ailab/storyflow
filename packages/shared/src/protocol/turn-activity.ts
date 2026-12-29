// input: Host-observed execution facts for one running turn
// output: TurnActivity snapshot shared by session events and session payloads
// pos: Transport contract; memory-only and never written to session.jsonl

import type { SubagentProgress } from '@craft-agent/core/types'

/** What the model side of the turn is doing. Ignored while tools are running. */
export type ModelPhase = 'waiting' | 'connected' | 'thinking' | 'responding' | 'preparing_tool'

export interface RunningTool {
  id: string
  /** Product tool name. Arguments, commands and paths are deliberately absent. */
  name: string
  /** For a subtask that reported progress, when its run left the concurrency queue. */
  startedAt: number
  lastOutputAt: number
  /** Latest progress of a subtask. Absent for other tools and while a subtask is queued. */
  subtask?: Omit<SubagentProgress, 'startedAt'>
}

/**
 * Independent facts about a running turn, not one combined status. The client
 * decides which one to show and derives "stalled" from silence.
 *
 * All timestamps use the Host clock.
 */
export interface TurnActivity {
  /** When this snapshot was taken. Receivers use it to shift the other timestamps to their own clock. */
  observedAt: number
  turnStartedAt: number
  /**
   * Silence is measured from here: the last model output or tool boundary, or
   * the end of a retry delay or user prompt.
   */
  silentSince: number
  model: {
    phase: ModelPhase
    startedAt: number
    /** False until the current request delivers its first content. */
    hasOutput: boolean
    /** Tool being prepared while phase is `preparing_tool`. */
    toolName?: string
  }
  /** Tools can run in parallel. Oldest first. */
  tools: RunningTool[]
  retry?: { attempt: number; maxAttempts: number; resumesAt: number }
  compactingSince?: number
  awaitingUserSince?: number
  /** Set from the stop request until the session settles. */
  stoppingSince?: number
}
