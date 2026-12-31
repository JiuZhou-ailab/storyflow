// input: Renderer recovery RPC requests and the Electron user-data directory
// output: App-owned recovery records kept separate from projects, logs, and diagnostics
// pos: Electron-only handler boundary for failed writing-document saves

import { app } from 'electron'
import { join } from 'node:path'
import { RPC_CHANNELS, type SaveDocumentRecoveryRequest } from '@craft-agent/shared/protocol'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from './handler-deps'
import { deleteDocumentRecovery, listDocumentRecoveries, saveDocumentRecovery } from '../document-recovery'

export const GUI_HANDLED_CHANNELS = [
  RPC_CHANNELS.file.LIST_DOCUMENT_RECOVERIES,
  RPC_CHANNELS.file.SAVE_DOCUMENT_RECOVERY,
  RPC_CHANNELS.file.DELETE_DOCUMENT_RECOVERY,
] as const

const recoveryDirectory = () => join(app.getPath('userData'), 'document-recovery')

export function registerDocumentRecoveryHandlers(server: RpcServer, _deps: HandlerDeps): void {
  server.handle(RPC_CHANNELS.file.LIST_DOCUMENT_RECOVERIES, async () => listDocumentRecoveries(recoveryDirectory()))
  server.handle(RPC_CHANNELS.file.SAVE_DOCUMENT_RECOVERY, async (_ctx, request: SaveDocumentRecoveryRequest) => saveDocumentRecovery(recoveryDirectory(), request))
  server.handle(RPC_CHANNELS.file.DELETE_DOCUMENT_RECOVERY, async (_ctx, id: string) => deleteDocumentRecovery(recoveryDirectory(), id))
}
