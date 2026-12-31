// input: Validated Pi init config, authenticated registry, Host tool bridges, process-owned turn projection, and session paths
// output: One fully bound primary Pi AgentSession plus its system-prompt projection
// pos: Pi SDK session construction boundary, separate from JSONL command dispatch

import { join } from "node:path";
import { mkdirSync, readdirSync, statSync, existsSync } from "node:fs";
import {
  createAgentSession,
  SessionManager as PiSessionManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  ModelRuntime,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ModelCallRecord } from "../../core/src/types/index.ts";
import type { UserQuestionResponse } from "../../session-tools-core/src/types.ts";
import { getSessionPath } from "../../shared/src/sessions/storage.ts";
import type {
  PiInitMessage,
  PiOutboundMessage,
  PiToolExecuteResult,
} from "../../shared/src/agent/backend/pi/protocol.ts";
import type { ConversationRewindBoundary } from "../../shared/src/agent/backend/types.ts";
import { createSearchTool } from "./tools/search/create-search-tool.ts";
import { resolveSearchProvider } from "./tools/search/resolve-provider.ts";
import { createWebFetchTool } from "./tools/web-fetch.ts";
import { createWebScrapeTool } from "./tools/web-scrape.ts";
import { createBashTimeoutExtension } from "./bash-tool.ts";
import { createCreateOnlyWriteToolDefinition } from "./write-tool.ts";
import { createProjectResourceLoader } from "./project-resource-loader.ts";
import { createExtensionUIContext } from "./extension-ui.ts";
import type { createSystemPromptOverride } from "./system-prompt-override.ts";
import { createProviderHooks } from "./provider-hooks.ts";
import { createDiagnosticReporter, observeSessionDiagnostics } from "./diagnostics.ts";
import { findProductRewindBoundary } from "./product-rewind.ts";
import {
  createSubagentExtension,
  type SubagentHookContext,
} from "./subagent-tool.ts";
import { resolveChatGptPlanModel, resolvePiModel } from "./model-resolution.ts";
import type { createToolHooks } from "./tool-hooks.ts";

interface PrimaryPiSessionContext {
  config: PiInitMessage;
  systemPromptOverride: ReturnType<typeof createSystemPromptOverride>;
  getConfig(): PiInitMessage;
  cwd: string;
  agentDir: string;
  modelRuntime: ModelRuntime;
  thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
  activeSubagentSessions: Set<AgentSession>;
  buildProxyTools(): ToolDefinition<any, any>[];
  createSessionToolHooks(state: {
    getSession(): AgentSession | null;
    getUserRequest(): string;
    intentByCallId: Map<string, string>;
    toolResultTokens: number;
  }): ReturnType<typeof createToolHooks>;
  getCurrentUserMessage(): string;
  requestHostTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<PiToolExecuteResult>;
  executeSessionRewind(
    session: AgentSession,
    targetId: string,
    options: Parameters<AgentSession["navigateTree"]>[1],
    boundary: ConversationRewindBoundary,
  ): Promise<Awaited<ReturnType<AgentSession["navigateTree"]>>>;
  handleShutdown(): void;
  /** Main-session calls only; subagents run in their own sessions. */
  onModelCall(call: ModelCallRecord): void;
  send(message: PiOutboundMessage): void;
  debug(message: string): void;
}

function findMostRecentSessionFile(sessionDir: string): string | null {
  if (!existsSync(sessionDir)) return null;
  let best: { path: string; mtime: number } | null = null;
  for (const entry of readdirSync(sessionDir)) {
    if (!entry.endsWith(".jsonl")) continue;
    const fullPath = join(sessionDir, entry);
    const mtime = statSync(fullPath).mtimeMs;
    if (!best || mtime > best.mtime) best = { path: fullPath, mtime };
  }
  return best?.path ?? null;
}

export async function createPrimaryPiSession(
  context: PrimaryPiSessionContext,
): Promise<{
  session: AgentSession;
  systemPromptOverride: ReturnType<typeof createSystemPromptOverride>;
}> {
  const {
    config,
    cwd,
    agentDir,
    modelRuntime,
    thinkingLevel: piThinkingLevel,
    activeSubagentSessions,
    buildProxyTools,
    createSessionToolHooks,
    getCurrentUserMessage,
    requestHostTool,
    executeSessionRewind,
    handleShutdown,
    send,
    debug: debugLog,
  } = context;
  let activeSession: AgentSession | null = null;
  // Search is an independent managed capability. The host's loopback broker
  // owns account authorization; createSearchTool owns credential-free fallback.
  const searchProvider = {
    get name() {
      return resolveSearchProvider().name;
    },
    async search(query: string, count: number) {
      return resolveSearchProvider().search(query, count);
    },
  };
  const searchTool = createSearchTool(searchProvider);
  const webFetchTool = createWebFetchTool(() =>
    config ? getSessionPath(config.workspaceRootPath, config.sessionId) : null,
  );
  const webTools = [searchTool, webFetchTool, createWebScrapeTool()];

  // Pi owns its built-in tool implementations. Storyflow registers only
  // product capabilities plus two contracts over native tools: create-only
  // write, and the bash timeout added as an Extension below (ADR 0018).
  const nativeToolNames = [
    "read",
    "bash",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
  ];
  const proxyTools = buildProxyTools();
  const customTools: ToolDefinition<any, any>[] = [
    createCreateOnlyWriteToolDefinition(cwd),
    ...webTools,
    ...proxyTools,
  ];
  const toolAllowlist = [
    ...nativeToolNames,
    ...webTools.map((tool) => tool.name),
    ...proxyTools.map((tool) => tool.name),
  ];
  const systemPromptOverride = context.systemPromptOverride;
  const toolHooks = createSessionToolHooks({
    getSession: () => activeSession,
    getUserRequest: getCurrentUserMessage,
    intentByCallId: new Map(),
    toolResultTokens: 0,
  });
  const reportMain = createDiagnosticReporter(send, 'main');
  const reportSubagent = createDiagnosticReporter(send, 'subagent');
  const makeProviderHooks = (
    getSession: () => AgentSession | null,
    report = reportSubagent,
    onModelCall?: (call: ModelCallRecord) => void,
  ) => createProviderHooks({
    report,
    enable1MContext: config.enable1MContext === true,
    onModelCall,
    fallback: { getSession, getConfig: context.getConfig, notify: modelFallback => send({ type: 'extension_notification', message: '', modelFallback }), diagnostic: data => debugLog(JSON.stringify(data)) },
  });
  const providerHooks = makeProviderHooks(() => activeSession, reportMain, context.onModelCall);
  const subagentExtension = createSubagentExtension({
    cwd,
    agentDir,
    modelRuntime,
    thinkingLevel: piThinkingLevel,
    toolDefinitions: customTools,
    activeSessions: activeSubagentSessions,
    createProviderHooks: getSession => makeProviderHooks(getSession),
    observeSession: session => observeSessionDiagnostics(session, reportSubagent),
    createSessionHooks: (context: SubagentHookContext) =>
      createSessionToolHooks({
        getSession: () => context.session,
        getUserRequest: () => context.userRequest,
        intentByCallId: new Map(),
        toolResultTokens: 0,
      }),
  });
  customTools.push(subagentExtension.tool);
  toolAllowlist.push(subagentExtension.tool.name);
  debugLog(
    `Session tools: ${nativeToolNames.length} Pi native + ${webTools.length} web + ${proxyTools.length} proxy`,
  );

  // Build session options
  const sessionOptions: CreateAgentSessionOptions = {
    cwd,
    modelRuntime,
    customTools,
    tools: toolAllowlist,
    agentDir,
    ...(piThinkingLevel ? { thinkingLevel: piThinkingLevel } : {}),
  };

  // Every session uses the explicit Storyflow ResourceLoader so prompt and
  // permission hooks cannot be bypassed by non-persisted/free contexts.
  const { resourceLoader, settingsManager } = await createProjectResourceLoader(
    {
      cwd,
      contextRoot: config.projectRoot,
      agentDir,
      systemPromptOverride: systemPromptOverride.overrideResourcePrompt,
      // Third-party extensions can override providers or read runtime credentials.
      noExtensions: config.chatGptPlan !== undefined,
      extensionFactories: [
        systemPromptOverride.extension,
        providerHooks,
        toolHooks,
        subagentExtension,
        createBashTimeoutExtension(cwd),
      ],
    },
  );
  sessionOptions.resourceLoader = resourceLoader;
  sessionOptions.settingsManager = settingsManager;

  const extensionToolNames = new Set<string>();
  const loadedExtensions = resourceLoader.getExtensions();
  debugLog(
    `Loaded Pi Extensions: ${loadedExtensions.extensions.map((extension) => extension.path).join(", ") || "(none)"}`,
  );
  for (const error of loadedExtensions.errors) {
    debugLog(`Pi Extension load error (${error.path}): ${error.error}`);
  }
  // Pi's createAgentSession gives customTools precedence over same-named
  // Extension tools, so overlaps are informational, not fatal.
  for (const extension of loadedExtensions.extensions) {
    if (extension.path.startsWith("<inline:")) continue;
    for (const toolName of extension.tools.keys()) {
      if (toolAllowlist.includes(toolName)) {
        debugLog(
          `Extension tool '${toolName}' from ${extension.path} is shadowed by the Storyflow tool of the same name`,
        );
        continue;
      }
      extensionToolNames.add(toolName);
    }
  }
  sessionOptions.tools = [...toolAllowlist, ...extensionToolNames];

  if (config.sessionPath) {
    // Session resume: use a per-Craft-session directory so the Pi SDK can
    // persist and resume its own session across subprocess restarts.
    // Open the existing file explicitly: continueRecent skips damaged headers
    // and could silently replace a product conversation with an empty session.
    const sessionDir = join(config.sessionPath, ".pi-sessions");
    mkdirSync(sessionDir, { recursive: true });

    if (config.branchFromSessionPath) {
      // Branching: fork from the parent session's Pi session file.
      // Branches must not silently degrade to fresh sessions.
      const parentPiSessionDir = join(
        config.branchFromSessionPath,
        ".pi-sessions",
      );
      const parentPiSessionFile = findMostRecentSessionFile(parentPiSessionDir);
      if (!parentPiSessionFile) {
        throw new Error(
          `Pi branch preflight failed: no parent Pi session file found in ${parentPiSessionDir}`,
        );
      }

      debugLog(`Forking Pi session from parent: ${parentPiSessionFile}`);
      const forkedSessionManager = PiSessionManager.forkFrom(
        parentPiSessionFile,
        cwd,
        sessionDir,
      );

      // Strict branch cutoff: move leaf to the selected parent entry if provided.
      // This is Pi's equivalent of Claude resumeSessionAt.
      if (config.branchFromSdkTurnId) {
        const anchorId = config.branchFromSdkTurnId;
        const anchorEntry = forkedSessionManager.getEntry(anchorId);
        if (!anchorEntry) {
          throw new Error(
            `Pi branch preflight failed: branch anchor not found: ${anchorId}`,
          );
        }
        forkedSessionManager.branch(anchorId);
        debugLog(`Applied Pi branch cutoff at entry: ${anchorId}`);
      }

      sessionOptions.sessionManager = forkedSessionManager;
    } else {
      const existingFile = findMostRecentSessionFile(sessionDir);
      if (existingFile && statSync(existingFile).size === 0) {
        throw new Error(`Pi resume failed: empty history file: ${existingFile}`);
      }
      sessionOptions.sessionManager = existingFile
        ? PiSessionManager.open(existingFile, sessionDir, cwd)
        : PiSessionManager.create(cwd, sessionDir);
    }
  }

  // Set model if specified
  if (config.chatGptPlan) {
    const model = resolveChatGptPlanModel(modelRuntime, config.model, config.chatGptPlan);
    if (!model) throw new Error(`Model is not available for this ChatGPT subscription: ${config.model}`);
    sessionOptions.model = model;
  } else if (config.model) {
    try {
      const piModel = resolvePiModel(
        modelRuntime,
        config.model,
        config.piAuth?.provider,
        Boolean(config.customEndpoint && config.baseUrl?.trim()),
      );
      if (piModel) {
        // Verify resolved model's provider is compatible with the authenticated provider.
        // Without this, a model that resolves to a different provider (e.g. azure-openai-responses
        // when authed as github-copilot) would cause "No API key found" at runtime.
        const resolvedProvider = (piModel as any)?.provider;
        const isCompatible =
          !config.piAuth ||
          resolvedProvider === config.piAuth.provider ||
          resolvedProvider === "custom-endpoint";
        if (isCompatible) {
          sessionOptions.model = piModel;
        } else {
          debugLog(
            `Model ${config.model} resolved to incompatible provider ${resolvedProvider} (expected ${config.piAuth!.provider}), skipping`,
          );
        }
      }
    } catch {
      debugLog(`Could not resolve Pi model: ${config.model}`);
    }
  }

  // Create the session with Pi-native tools plus explicit Product Host capabilities.
  const { session } = await createAgentSession(sessionOptions);
  activeSession = session;
  // Lives as long as the session: manual compaction runs outside any prompt.
  observeSessionDiagnostics(session, reportMain);

  const notifyExtension = (
    message: string,
    level?: "info" | "warning" | "error",
  ): void => send({ type: "extension_notification", message, level });

  try {
    await session.bindExtensions({
      uiContext: createExtensionUIContext(
        session.extensionRunner.getUIContext(),
        {
          askUserQuestion: async (question) => {
            const result = await requestHostTool(
              "mcp__session__ask_user_question",
              {
                questions: [question],
              },
            );
            if (result.isError) throw new Error(result.content);

            const parsed = JSON.parse(result.content) as unknown;
            if (
              !parsed ||
              typeof parsed !== "object" ||
              !("answers" in parsed) ||
              !parsed.answers ||
              typeof parsed.answers !== "object"
            ) {
              throw new Error(
                "Host returned an invalid user-question response.",
              );
            }
            return parsed as UserQuestionResponse;
          },
          notify: notifyExtension,
        },
      ),
      mode: "rpc",
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: async () => ({ cancelled: true }),
        fork: async () => ({ cancelled: true }),
        navigateTree: async (targetId, options) => {
          const target = session.sessionManager.getEntry(targetId);
          if (target?.type !== "message" || target.message.role !== "user") {
            throw new Error(
              "Storyflow currently supports Extension tree navigation only to mapped user messages.",
            );
          }

          const boundary = findProductRewindBoundary(
            session.sessionManager.getEntries(),
            { userEntryId: targetId },
          );
          if (!boundary) {
            throw new Error(
              "This checkpoint predates safe Storyflow rewind mapping and cannot be restored.",
            );
          }

          const projection = {
            retainThroughMessageId: boundary.retainThroughMessageId,
            ...(boundary.draftText !== undefined
              ? { draftText: boundary.draftText }
              : {}),
          };
          return executeSessionRewind(session, targetId, options, projection);
        },
        switchSession: async () => ({ cancelled: true }),
        reload: () => session.reload(),
      },
      abortHandler: () => {
        void session.abort();
      },
      shutdownHandler: handleShutdown,
      onError: (error) => {
        notifyExtension(
          `Extension ${error.extensionPath} failed during ${error.event}: ${error.error}`,
          "error",
        );
      },
    });
    debugLog(
      `Pi Extension commands: ${
        session.extensionRunner
          .getRegisteredCommands()
          .map((command) => command.invocationName)
          .join(", ") || "(none)"
      }`,
    );
  } catch (error) {
    session.dispose();
    throw error;
  }

  debugLog(
    `Created Pi session: ${session.sessionId} (${toolAllowlist.length} tools)`,
  );

  // Notify main process of session ID
  send({ type: "session_id_update", sessionId: session.sessionId });

  return { session, systemPromptOverride };
}
