// input: Export requests from app windows, the local session manager, and log files under userData
// output: Bundle previews and a ZIP saved where the user chose; nothing is uploaded
// pos: Disk and dialog boundary for diagnostic bundles; content rules live in diagnostic-bundle

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { join } from 'node:path'
import { i18n } from '@craft-agent/shared/i18n'
import { getLlmConnection, isManagedLlmConnectionSlug } from '@craft-agent/shared/config'
import type { SessionManager } from '@craft-agent/server-core/sessions'
import type { DiagnosticBundleEntry, DiagnosticBundleExportResult } from '../../shared/types'
import { buildDiagnosticBundle, modelName, zipDiagnosticBundle, type DiagnosticBundleSource } from '../diagnostic-bundle'

/** A stuck disk write must not block exporting the records that explain it. */
const FLUSH_TIMEOUT_MS = 2_000

type SessionFiles = Pick<SessionManager, 'getSessionPath' | 'flushSession'>

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch { return undefined }
}

/** Rotations are numbered from the newest, so read them backwards. */
async function readRotated(path: string, backups: number): Promise<string[]> {
  const paths = Array.from({ length: backups }, (_, index) => `${path}.${backups - index}`)
  const texts = await Promise.all([...paths, path].map(readOptional))
  return texts.filter(text => text !== undefined)
}

async function readTranscript(sessions: SessionFiles | null, sessionId: string): Promise<string | undefined> {
  // Remote workspaces keep their sessions on the server, so they have no local path.
  const directory = sessions?.getSessionPath(sessionId)
  if (!sessions || !directory) return undefined
  await Promise.race([
    sessions.flushSession(sessionId).catch(() => undefined),
    new Promise(resolve => setTimeout(resolve, FLUSH_TIMEOUT_MS)),
  ])
  return readOptional(join(directory, 'session.jsonl'))
}

/** The connection kind only: names and endpoints of custom connections stay on this machine. */
function connectionKind(slug: unknown): string | undefined {
  if (typeof slug !== 'string') return undefined
  if (isManagedLlmConnectionSlug(slug)) return 'managed'
  const connection = getLlmConnection(slug)
  if (!connection) return 'unknown'
  return connection.customEndpoint || connection.baseUrl ? 'custom' : connection.piAuthProvider ?? connection.providerType
}

function describeEnvironment(transcript: string | undefined): Record<string, unknown> {
  let header: Record<string, unknown> = {}
  try { header = JSON.parse(transcript?.slice(0, transcript.indexOf('\n')) ?? '{}') ?? {} } catch { /* The bundle reports the transcript as missing. */ }
  return {
    app_version: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    os_release: release(),
    arch: process.arch,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    language: i18n.language,
    system_locale: app.getLocale(),
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    model: modelName(header.model),
    connection: connectionKind(header.llmConnection),
  }
}

async function collectSource(sessions: SessionFiles | null, sessionId: string | undefined): Promise<DiagnosticBundleSource> {
  const logs = join(app.getPath('userData'), 'logs')
  const [transcript, diagnostics, startup] = await Promise.all([
    sessionId ? readTranscript(sessions, sessionId) : undefined,
    // Written by the structured diagnostics log (#691): the active file plus three rotations.
    readRotated(join(logs, 'diagnostics.jsonl'), 3),
    readRotated(join(logs, 'startup.jsonl'), 1),
  ])
  return { sessionId, transcript, diagnostics, startup, environment: describeEnvironment(transcript), homeDir: homedir() }
}

function optionalSessionId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !/^[\w-]{1,200}$/.test(value)) throw new Error('Invalid session ID')
  return value
}

function bundleFileName(sessionId: string | undefined, now: Date): string {
  const part = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}`
  return `storyflow-diagnostics-${sessionId ?? 'app'}-${stamp}.zip`
}

export function registerDiagnosticBundleIpc(deps: { getSessionManager(): SessionFiles | null }): void {
  /** Reveal accepts only bundles saved in this run, never a path chosen by the renderer. */
  const saved = new Map<string, string>()

  ipcMain.handle('diagnosticBundle:preview', async (_event, rawSessionId: unknown): Promise<DiagnosticBundleEntry[]> => {
    const source = await collectSource(deps.getSessionManager(), optionalSessionId(rawSessionId))
    const bundle = await buildDiagnosticBundle(source, { diagnosticId: randomUUID(), createdAt: new Date(), includeContent: true })
    return bundle.entries
  })

  ipcMain.handle('diagnosticBundle:export', async (event, input: { sessionId?: unknown; includeContent?: unknown }): Promise<DiagnosticBundleExportResult> => {
    const sessionId = optionalSessionId(input?.sessionId)
    const createdAt = new Date()
    const options = { defaultPath: bundleFileName(sessionId, createdAt), filters: [{ name: 'ZIP', extensions: ['zip'] }] }
    const window = BrowserWindow.fromWebContents(event.sender)
    const { canceled, filePath } = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
    if (canceled || !filePath) return { saved: false }

    const diagnosticId = randomUUID()
    const source = await collectSource(deps.getSessionManager(), sessionId)
    const bundle = await buildDiagnosticBundle(source, { diagnosticId, createdAt, includeContent: input?.includeContent === true })
    // Write beside the target first, so a full disk cannot leave a broken ZIP under the chosen name.
    const partial = `${filePath}.${diagnosticId}.tmp`
    try {
      await writeFile(partial, zipDiagnosticBundle(bundle), { mode: 0o600 })
      await rename(partial, filePath)
    } catch (error) {
      await rm(partial, { force: true })
      throw error
    }
    saved.set(diagnosticId, filePath)
    return { saved: true, diagnosticId }
  })

  ipcMain.handle('diagnosticBundle:reveal', (_event, diagnosticId: unknown) => {
    const path = typeof diagnosticId === 'string' ? saved.get(diagnosticId) : undefined
    if (path) shell.showItemInFolder(path)
  })
}
