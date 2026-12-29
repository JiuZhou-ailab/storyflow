// input: One complete log line plus size and backup limits
// output: Synchronous append with numbered backups (`file.1` is the newest)
// pos: Shared file primitive for main-process logs; callers decide how to report failures

import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export interface RotationLimits {
  maxBytes: number
  /** Rotated files kept beside the active one. */
  backups: number
}

function ignoreMissing(action: () => void): void {
  try { action() } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Rotate before a write that would exceed the limit, so a line never spans two files. */
export function rotateLogIfNeeded(path: string, nextBytes: number, { maxBytes, backups }: RotationLimits): void {
  let size = 0
  ignoreMissing(() => { size = statSync(path).size })
  if (size === 0 || size + nextBytes <= maxBytes) return
  rmSync(`${path}.${backups}`, { force: true })
  for (let index = backups - 1; index >= 1; index--) {
    ignoreMissing(() => renameSync(`${path}.${index}`, `${path}.${index + 1}`))
  }
  renameSync(path, `${path}.1`)
}

export function appendLogLine(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, line, { encoding: 'utf8', mode: 0o600 })
}
