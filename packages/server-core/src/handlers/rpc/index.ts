// input: Shared RPC transport plus platform and SessionManager dependencies
// output: Core RPC registration split between shell-safe and runtime-gated domains
// pos: Defines the server-core capability boundary exposed by every host

import type { RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerDeps } from '../handler-deps'

import { registerAuthHandlers } from './auth'
import { registerAutomationsHandlers } from './automations'
import { registerFilesHandlers } from './files'
import { registerWorkspaceFileMutationHandlers } from './workspace-file-mutations'
import { registerLabelsHandlers } from './labels'
import { registerLlmConnectionsHandlers } from './llm-connections'
import { registerOAuthHandlers } from './oauth'
import { registerResourcesHandlers } from './resources'
import { registerOnboardingHandlers } from './onboarding'
import { registerSearchHandlers } from './search'
import { registerSessionsHandlers } from './sessions'
export { registerSessionsHandlers, cleanupSessionFileWatchForClient } from './sessions'
import { registerServerHandlers } from './server'
import type { ServerHandlerContext } from '../../bootstrap/headless-start'
export type { ServerHandlerContext } from '../../bootstrap/headless-start'
export { getHealthCheck } from './server'
import { registerSettingsHandlers } from './settings'
import { registerSkillsHandlers } from './skills'
import { registerSourcesHandlers } from './sources'
import { registerStatusesHandlers } from './statuses'
import { registerSystemCoreHandlers } from './system'
import { registerTransferHandlers } from './transfer'
import { registerWorkspaceCoreHandlers } from './workspace'
import { registerMessagingHandlers } from './messaging'
import { createInitGatedRpcServer } from './init-gated-server'
import { resolveContextWorkspaceId } from './file-workspace-scope'

export { createInitGatedRpcServer } from './init-gated-server'

const EXPLICIT_WORKSPACE_ARG_CHANNELS = new Set<string>([
  RPC_CHANNELS.sessions.LIST_BY_WORKSPACE,
  RPC_CHANNELS.sessions.CREATE,
  RPC_CHANNELS.sessions.MARK_ALL_READ,
])

export function resolveRuntimeGateScope(
  ctx: RequestContext,
  channel: string,
  args: unknown[],
  deps: HandlerDeps,
): string | null | undefined {
  if (channel === RPC_CHANNELS.sessions.GET_UNREAD_SUMMARY
    || channel === RPC_CHANNELS.settings.GET_FREE_STORAGE
    || channel === RPC_CHANNELS.settings.SET_FREE_STORAGE) return null
  if (EXPLICIT_WORKSPACE_ARG_CHANNELS.has(channel)) {
    const requestedWorkspaceId = args[0]
    if (typeof requestedWorkspaceId === 'string' && requestedWorkspaceId.length > 0) {
      return requestedWorkspaceId
    }
  }
  return resolveContextWorkspaceId(ctx, deps)
}

export function registerCoreRpcHandlers(
  server: RpcServer,
  deps: HandlerDeps,
  serverCtx?: ServerHandlerContext,
): void {
  const runtimeServer = createInitGatedRpcServer(
    server,
    (scopeId) => deps.sessionManager.waitForInit(scopeId),
    // ADR 0013: match the workspace the handler itself will read from (including explicit
    // workspace-arg channels like sessions:listByWorkspace), so one failing Project never
    // blocks Free Conversations or unrelated Projects.
    (ctx, channel, args) => resolveRuntimeGateScope(ctx, channel, args, deps),
  )

  registerAuthHandlers(server, deps)
  registerAutomationsHandlers(runtimeServer, deps)
  registerFilesHandlers(server, deps)
  registerWorkspaceFileMutationHandlers(server, deps)
  registerLabelsHandlers(server, deps)
  registerLlmConnectionsHandlers(runtimeServer, deps)
  registerOAuthHandlers(runtimeServer, deps)
  registerOnboardingHandlers(server, deps)
  registerResourcesHandlers(server, deps)
  registerSearchHandlers(runtimeServer, deps)
  registerSessionsHandlers(runtimeServer, deps)
  if (serverCtx) registerServerHandlers(server, deps, serverCtx)
  registerSettingsHandlers(runtimeServer, deps)
  registerSkillsHandlers(server, deps)
  registerSourcesHandlers(server, deps)
  registerStatusesHandlers(server, deps)
  registerSystemCoreHandlers(server, deps)
  registerTransferHandlers(server)
  registerWorkspaceCoreHandlers(server, deps)
  registerMessagingHandlers(runtimeServer, deps)
}
