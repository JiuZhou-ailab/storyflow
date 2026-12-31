// input: App-owned recovery records for failed text-document saves
// output: Atomic, private recovery files outside project trees, logs, and diagnostics
// pos: Small filesystem store used only by the Electron recovery RPC handlers

import { createHash } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { DocumentRecoveryRecord, SaveDocumentRecoveryRequest } from '@craft-agent/shared/protocol'

const RECOVERY_FILE_SUFFIX = '.json'
const MAX_RECOVERY_BYTES = 5 * 1024 * 1024

function recoveryId(path: string, sessionId?: string): string {
  return createHash('sha256').update(sessionId ? `${path}\0${sessionId}` : path).digest('hex')
}

function recoveryPath(directory: string, id: string): string {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid recovery id')
  return join(directory, `${id}${RECOVERY_FILE_SUFFIX}`)
}

function isRecord(value: unknown): value is DocumentRecoveryRecord {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<DocumentRecoveryRecord>
  return typeof item.id === 'string'
    && /^[a-f0-9]{64}$/.test(item.id)
    && typeof item.path === 'string'
    && item.path.length > 0
    && typeof item.content === 'string'
    && Buffer.byteLength(item.content) <= MAX_RECOVERY_BYTES
    && typeof item.version === 'string'
    && typeof item.updatedAt === 'number'
    && Number.isFinite(item.updatedAt)
    && !!item.format
    && typeof item.format.bom === 'boolean'
    && typeof item.format.crlf === 'boolean'
}

async function durableJson(path: string, value: unknown): Promise<void> {
  const temporaryPath = `${path}.tmp-${process.pid}-${Date.now()}`
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')
  const file = await open(temporaryPath, 'wx', 0o600)
  try {
    await file.writeFile(bytes)
    await file.sync()
  } finally {
    await file.close()
  }
  try {
    await rename(temporaryPath, path)
  } catch (error) {
    await unlink(temporaryPath).catch(() => {})
    throw error
  }
}

export async function saveDocumentRecovery(directory: string, request: SaveDocumentRecoveryRequest): Promise<DocumentRecoveryRecord> {
  if (!request || typeof request.path !== 'string' || request.path.length === 0) throw new Error('Invalid recovery target')
  if (typeof request.content !== 'string' || Buffer.byteLength(request.content) > MAX_RECOVERY_BYTES) throw new Error('Recovery content exceeds the text editing limit')
  if (typeof request.version !== 'string') throw new Error('Invalid recovery version')
  if (request.recoveryId !== undefined && !/^[a-f0-9]{64}$/.test(request.recoveryId)) throw new Error('Invalid recovery id')
  const format = { bom: request.format?.bom === true, crlf: request.format?.crlf === true }
  const record: DocumentRecoveryRecord = {
    id: request.recoveryId ?? recoveryId(request.path, request.sessionId),
    path: request.path,
    content: request.content,
    version: request.version,
    format,
    updatedAt: Date.now(),
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await durableJson(recoveryPath(directory, record.id), record)
  return record
}

export async function listDocumentRecoveries(directory: string): Promise<DocumentRecoveryRecord[]> {
  let names: string[]
  try { names = await readdir(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const records: DocumentRecoveryRecord[] = []
  for (const name of names) {
    if (!name.endsWith(RECOVERY_FILE_SUFFIX)) continue
    try {
      const value: unknown = JSON.parse(await readFile(join(directory, name), 'utf8'))
      if (isRecord(value)) records.push(value)
    } catch {
      // Ignore incomplete or corrupt recovery entries. They are never user files.
    }
  }
  return records.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function deleteDocumentRecovery(directory: string, id: string): Promise<void> {
  await rm(recoveryPath(directory, id), { force: true })
}

export function getDocumentRecoveryId(path: string): string {
  return recoveryId(path)
}
