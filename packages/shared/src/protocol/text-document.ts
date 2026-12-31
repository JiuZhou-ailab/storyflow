// input: A runtime-owned file identity and text editing commands
// output: Versioned text snapshots and save outcomes
// pos: Interactive text editing contract; independent of legacy file writes
export interface TextDocumentTarget { path: string; sessionId?: string; page?: number }
export interface TextDocumentSnapshot {
  content: string
  version: string
  format: { bom: boolean; crlf: boolean }
  readOnly: boolean
  reason?: string
  /** Present only for a bounded, read-only preview of an oversized file. */
  page?: { index: number; count: number }
}
export interface TextDocumentSave extends TextDocumentTarget {
  /** Expected disk version; '' expects the file to be absent and recreates it. */
  version: string
  content: string
  format?: { bom: boolean; crlf: boolean }
}
export type TextDocumentSaveResult =
  | { status: 'saved'; version: string }
  | { status: 'conflict' | 'missing' }


export interface DocumentRecoveryRecord {
  id: string
  path: string
  content: string
  version: string
  format: { bom: boolean; crlf: boolean }
  updatedAt: number
}

export interface SaveDocumentRecoveryRequest {
  path: string
  content: string
  version: string
  format?: { bom: boolean; crlf: boolean }
  /** Stable owner for one editor lifetime. A new editor must not replace an older pending copy. */
  sessionId?: string
  /** Existing copy being updated after recovery. */
  recoveryId?: string
}
